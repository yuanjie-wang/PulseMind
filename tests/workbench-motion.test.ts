// ── 右侧停靠面板的弹出/关闭动画（2026-12-07，user「右侧边窗口弹出、关闭时增加动画」）──
// 面板此前 `if (!open) return <></>` 硬挂硬卸。现在的契约：关面板时壳留场
// 240ms（pointer-transparent）播 slide+fade 再卸载，开面板即挂载播入场；
// 只动 transform+opacity，不动画宽度——宽度被拖拽手柄、对话列 paddingRight
// 预留与原生 webview rightInset 三方消费，动画宽度会把 renderer↔main IPC
// 循环拖进过渡里（WorkbenchPane 的宽度注记同源）。像素级效果看真机，本文件
// 钉接线与不变量。
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const pane = read('src/renderer/src/components/workbench/WorkbenchPane.tsx')

describe('workbench dock motion', () => {
  it('keeps the shell mounted through the exit, unmounts after the hold', () => {
    // render 期调整翻转留场（React 官方模式，同 SubAgentSessionView 的窗口重置）
    expect(pane).toContain('const [holdClosed, setHoldClosed] = useState(false)')
    expect(pane).toContain('if (!open && wasOpen) {')
    // 卸载门从「open 一翻就走」变成「留场到期才走」
    expect(pane).toContain('if (!mounted) return <></>')
    expect(pane).not.toContain('if (!open) return <></>')
    // 留场时长 = 慢档 + 一帧余量，且由动效 token 推出（不手写裸数）
    expect(pane).toContain('const WORKBENCH_EXIT_MS = Number.parseFloat(MOTION.slow) * 1000 + 60')
  })

  it('slides with transform+opacity only — the width is never animated', () => {
    expect(pane).toContain('@keyframes pm-workbench-in { from { opacity: 0; transform: translateX(24px); } }')
    expect(pane).toContain('@keyframes pm-workbench-out { to { opacity: 0; transform: translateX(24px); } }')
    // 模板字面量形态断言（文件里是 TS 模板，运行时才插值成 token 值）
    expect(pane).toContain('animation: pm-workbench-in ${MOTION.slow} ${EASE};')
    expect(pane).toContain('animation: pm-workbench-out ${MOTION.base} ${EASE} forwards;')
    // 退场壳不可点；入场无 fill mode（动画结束即自然样式，聊天动效模块同一规矩）
    expect(pane).toContain("pointerEvents: leaving ? 'none' : undefined")
    expect(pane).not.toMatch(/transition:[^;]*width/)
  })

  it('collapses under reduced motion', () => {
    expect(pane).toContain('@media (prefers-reduced-motion: reduce) {')
    expect(pane).toContain('.${WORKBENCH_ENTER_CLASS}, .${WORKBENCH_EXIT_CLASS} { animation: none; }')
  })
})
