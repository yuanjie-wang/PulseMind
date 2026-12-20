// ── 右侧停靠面板的弹出/关闭动画（2026-12-07，user「右侧边窗口弹出、关闭时增加
// 动画」→「和左侧边栏看上去不一样」；2026-12-20「不要做成宽度收缩，而是平移」）──
// 左侧边栏的收放是 antd Sider 的宽度 tween（`.ant-layout-sider` 的
// `transition: all ${motionDurationMid}`——theme 把 mid 钉在 MOTION.base=0.16s，
// CSS 缺省 ease）：内容逐步露出、对话列同步挤压。右侧 dock 的面板自身不能用
// 宽度（红线：拖拽手柄/对话列预留/原生 webview inset 三方消费），也不做成
// 裁切/宽度收缩的揭示观感——面板整块平移滑入/滑出：
//   · 面板 = transform translateX（窗口右缘外 → 原位），0.16s ease；卡片形态
//     右缘还有 WORKBENCH_CARD_MARGIN，偏移走 --pm-workbench-offset 变量；
//   · 对话列预留 = ChatView 的 pm-reserve-tween 类，只在开合翻转的那一拍
//     做同频 padding-right 过渡；拖拽/resize/切会话保持 1:1 瞬时。
// 关面板时壳留场播完退场再卸载；reduced-motion 两侧都收掉。像素级效果看
// 真机，本文件钉接线与不变量。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const pane = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')
const chatView = read('src/renderer/src/components/layout/ChatView.tsx')

describe('workbench dock motion', () => {
  it('keeps the shell mounted through the exit, unmounts after the hold', () => {
    // render 期调整翻转留场（React 官方模式，同 SubAgentSessionView 的窗口重置）
    expect(pane).toContain('const [holdClosed, setHoldClosed] = useState(false)')
    expect(pane).toContain('if (!open && wasOpen) {')
    // 卸载门从「open 一翻就走」变成「留场到期才走」
    expect(pane).toContain('if (!mounted) return <></>')
    expect(pane).not.toContain('if (!open) return <></>')
    // 留场时长 = 动效档 + 一帧余量，且由动效 token 推出（不手写裸数）
    expect(pane).toContain('const WORKBENCH_EXIT_MS = Number.parseFloat(MOTION.base) * 1000 + 60')
  })

  it('slides the whole pane in/out at the left sidebar tempo — no fade, never a width or clip', () => {
    // 与左侧 Sider 的 `all ${motionDurationMid}`（0.16s，缺省 ease）逐值对齐。
    // 两端都显式写 transform（隐式端点易回落到 none，插值行为因浏览器而异）。
    expect(pane).toContain(
      '@keyframes pm-workbench-in { from { transform: translateX(var(--pm-workbench-offset, 100%)); } to { transform: translateX(0); } }',
    )
    expect(pane).toContain(
      '@keyframes pm-workbench-out { from { transform: translateX(0); } to { transform: translateX(var(--pm-workbench-offset, 100%)); } }',
    )
    // 偏移变量按卡片形态补齐右缘留白（只移 100% 会剩一条 5px 边）
    expect(pane).toContain("['--pm-workbench-offset' as string]: card ? `calc(100% + ${WORKBENCH_CARD_MARGIN}px)` : '100%'")
    // 裁切揭示形态退役（2026-12-20 裁定「不要做成宽度收缩，而是平移」）
    expect(pane).not.toContain('clip-path')
    // 模板字面量形态断言（文件里是 TS 模板，运行时才插值成 token 值）
    expect(pane).toContain('animation: pm-workbench-in ${MOTION.base} ease;')
    expect(pane).toContain('animation: pm-workbench-out ${MOTION.base} ease forwards;')
    // 旧形态（淡入 + 24px 位移）退役——它和左侧的宽度收放不是同一运动语言
    expect(pane).not.toContain('translateX(24px)')
    expect(pane).not.toContain('opacity: 0; transform')
    // 退场壳不可点；入场无 fill mode（动画结束即自然样式，聊天动效模块同一规矩）
    expect(pane).toContain("pointerEvents: leaving ? 'none' : undefined")
    // 宽度永不动画（三方消费红线）
    expect(pane).not.toMatch(/transition:[^;]*width/)
    expect(pane).not.toMatch(/animation:[^;]*\bwidth\b/)
  })

  it('tweens the chat reserve only across the open/close flip, same tempo', () => {
    // 预留的 tween 住在一枚gate 类里，与面板 clip 同频（0.16s ease）
    expect(chatView).toContain("const RESERVE_TWEEN_CLASS = 'pm-reserve-tween'")
    expect(chatView).toContain('.${RESERVE_TWEEN_CLASS} { transition: padding-right ${MOTION.base} ease; }')
    // 翻转那一拍挂类，到点摘类（渲染期调整 + effect 计时器，setState 只在回调里）
    expect(chatView).toContain('if (workbenchOpen !== reserveOpen) {')
    expect(chatView).toContain('setReserveTween((n) => n + 1)')
    expect(chatView).toContain('className={reserveTween > 0 ? RESERVE_TWEEN_CLASS : undefined}')
    // 预留的过渡只在类名下——inline 样式里不得出现 transition 键
    expect(chatView).toContain("paddingRight: workbenchOpen ? clampPaneWidth(workbenchWidth, chatAreaWidth)")
    expect(chatView).not.toContain("transition: 'padding-right")
    expect(chatView.match(/transition: padding-right/g) ?? []).toHaveLength(1)
    // reduced-motion 两侧都收掉
    expect(chatView).toContain('@media (prefers-reduced-motion: reduce) { .${RESERVE_TWEEN_CLASS} { transition: none; } }')
    expect(pane).toContain('@media (prefers-reduced-motion: reduce) {')
    expect(pane).toContain('.${WORKBENCH_ENTER_CLASS}, .${WORKBENCH_EXIT_CLASS} { animation: none; }')
  })
})
