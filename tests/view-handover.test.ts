// @vitest-environment jsdom
// ── View hand-over (2026-12-07) ──
// 换页原本是一次硬切：store 一变，旧视图立刻卸载，内容区空着等懒加载分片
// 到达（打包版冷启动实测 33–77ms，快机器上一闪、慢机器上一拍空白）。ViewHost
// 现在往两个固定槽位里渲染：进来的分支在空槽里自己的 Suspense 边界下先挂好，
// 边界内的哨兵报告「已落定」，那一刻新槽才可见、带着淡入压在它替换的内容上；
// 离开的槽（首次落定时是聊天栏，由 onPendingChange 请 AppLayout 留在屏上）
// 在底下留到淡入跑完再卸载。本文件真挂 ViewHost 跑这套交接，外加 branchOf 与
// contentOf 的镜像契约和源码接线。
//
// 探针页面不会自己到达：七个 mock 工厂立刻解析，但探针组件在放行前抛出
// 一个被扣住的 promise（Suspense 回退），测试点名放行哪个（`arrive('settings')`）
// ——「分片在途」这个窗口因此是确定的，不靠计时器去猜。扣在组件渲染上而不是
// import 上：vitest 的 mock 工厂每个模块只执行一次，resetModules 也不会重跑。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let probeView: (name: string) => React.ReactElement = () => React.createElement('div')
let arrived: Record<string, boolean> = {}
let gates: Record<string, Promise<void> & { resolve: () => void }> = {}

// 未放行时抛出被扣住的 promise——这是 Suspense 的协议，不是钩子。
const assertArrived = (name: string): void => {
  if (arrived[name]) return
  if (!gates[name]) {
    let resolve!: () => void
    const promise = new Promise<void>((r) => { resolve = r })
    gates[name] = Object.assign(promise, { resolve })
  }
  throw gates[name]
}
const page = (name: string): { default: () => React.ReactElement } => ({
  default: () => {
    assertArrived(name)
    return probeView(name)
  },
})

// 工厂在懒加载 import() 时才执行，那时本模块的顶层早已跑完。
vi.mock('../src/renderer/src/components/search/SearchView', () => page('search'))
vi.mock('../src/renderer/src/components/settings/SettingsPage', () => page('settings'))
vi.mock('../src/renderer/src/components/layout/StatisticsPage', () => page('usage'))
vi.mock('../src/renderer/src/components/centers/CentersPage', () => page('centers'))
vi.mock('../src/renderer/src/components/routine/RoutineCenter', () => page('routines'))
vi.mock('../src/renderer/src/components/routine/TaskWizardPage', () => page('wizard'))
vi.mock('../src/renderer/src/components/routine/WorkflowRunViewPage', () => page('run'))

import { ViewHost, branchOf } from '../src/renderer/src/components/layout/ViewHost'
import { useNavigationStore } from '../src/renderer/src/stores/navigationStore'
import { VIEW_ENTER_CLASS, VIEW_ENTER_HOLD_MS } from '../src/renderer/src/components/layout/view-motion'
import { MOTION } from '../src/renderer/src/theme/tokens'
import { WORKFLOW_TASKS_UI } from '../src/shared/feature-flags'
import { CHAT_VIEW, type AppView } from '../src/renderer/src/navigation/types'

// React 的 act 需要环境声明；本文件每个挂载用例都靠 act 驱动。
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')
const host = read('src/renderer/src/components/layout/ViewHost.tsx')
const motion = read('src/renderer/src/components/layout/view-motion.ts')
const layout = read('src/renderer/src/components/layout/AppLayout.tsx')

// 懒加载的 import() 要过一拍宏任务才落定；多冲几轮，不依赖具体的调度细节。
const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
}
// 留场（淡入时长 + 一帧余量）过去。
const settle = async (): Promise<void> => {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, VIEW_ENTER_HOLD_MS + 80)) })
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null

function mount(): boolean[] {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const pending: boolean[] = []
  act(() => { root!.render(React.createElement(ViewHost, { onPendingChange: (p: boolean) => pending.push(p) })) })
  return pending
}

const names = (): string[] => Array.from(container.querySelectorAll('[data-view]')).map((el) => el.getAttribute('data-view') ?? '')
const slotOf = (name: string): HTMLElement => {
  const el = container.querySelector(`[data-view="${name}"]`)
  if (!el) throw new Error(`view not mounted: ${name}`)
  return el.parentElement as HTMLElement
}
const go = (view: AppView): void => { act(() => { useNavigationStore.getState().navigate(view) }) }
// 点名放行一个分片，等它落定。
const arrive = async (name: string): Promise<void> => {
  await act(async () => {
    arrived[name] = true
    gates[name]?.resolve()
  })
  await flush()
}
const last = (list: boolean[]): boolean | undefined => list[list.length - 1]

beforeEach(() => {
  arrived = {}
  gates = {}
  probeView = (name) => React.createElement('div', { 'data-view': name })
})

afterEach(() => {
  act(() => { root?.unmount() })
  root = null
  container?.remove()
  useNavigationStore.setState({ view: CHAT_VIEW, lastViewByKind: { chat: CHAT_VIEW } })
})

describe('view hand-over, mounted', () => {
  it('chat → view: the flag is up from mount until the first reveal\'s fade has run', async () => {
    go({ kind: 'settings' })
    const pending = mount()
    // 分片在途：进来的一槽不可见，屏上还没有它。
    expect(pending).toEqual([true])
    await flush()
    expect(names()).toEqual([])
    await arrive('settings')
    // 落定：新视图带着淡入入场，压在聊天栏上（标志仍为 true）。
    expect(names()).toEqual(['settings'])
    const slot = slotOf('settings')
    expect(slot.className).toContain(VIEW_ENTER_CLASS)
    expect(slot.style.zIndex).toBe('2')
    expect(last(pending)).toBe(true)
    await settle()
    // 淡入跑完：不再有层叠上下文，聊天栏解除保留。
    expect(slot.style.zIndex).toBe('')
    expect(last(pending)).toBe(false)
  })

  it('view → view: the outgoing view stays painted UNDER the entering one until its fade has run', async () => {
    go({ kind: 'search' })
    mount()
    await arrive('search')
    await settle()
    expect(names()).toEqual(['search'])

    go({ kind: 'settings' })
    // 新分片在途：屏上还是旧的，没有空窗。
    expect(names()).toEqual(['search'])
    await flush()
    expect(names()).toEqual(['search'])
    await arrive('settings')
    // 交接：新视图在上淡入，旧视图在底下——对辅助技术隐藏、不可点。
    // DOM 顺序即槽位顺序：search（槽 0，被替换）在 settings（槽 1）底下。
    expect(names()).toEqual(['search', 'settings'])
    const entering = slotOf('settings')
    const leaving = slotOf('search')
    expect(entering.className).toContain(VIEW_ENTER_CLASS)
    expect(entering.style.zIndex).toBe('2')
    expect(leaving.style.zIndex).toBe('1')
    expect(leaving.getAttribute('aria-hidden')).toBe('true')
    expect(leaving.style.pointerEvents).toBe('none')
    await settle()
    expect(names()).toEqual(['settings'])
    expect(slotOf('settings').style.zIndex).toBe('')
  })

  it('a third navigation before the hold ends: never a blank, and the leaving slot goes at the reveal', async () => {
    go({ kind: 'settings' })
    mount()
    await arrive('settings')
    await settle()
    go({ kind: 'search' })
    await arrive('search')
    expect(names()).toEqual(['settings', 'search'])
    // 留场还没结束就去第三页。分片在途时 React 不提交挂起的边界：屏上保持
    // search 压着 settings——不是「立刻丢掉 settings」，但同样没有空窗。
    go({ kind: 'usage' })
    await flush()
    expect(names()).toEqual(['settings', 'search'])
    await arrive('usage')
    // 落定那一刻 settings 让位：usage 压在它替换的 search 上。
    expect(names()).toEqual(['usage', 'search'])
    await settle()
    expect(names()).toEqual(['usage'])
  })

  it('a param inside the same branch updates the mounted view in place', async () => {
    go({ kind: 'settings' })
    mount()
    await arrive('settings')
    await settle()
    const el = container.querySelector('[data-view="settings"]')
    const slot = slotOf('settings')
    go({ kind: 'settings', settingsTab: 'memory' })
    await flush()
    // 同一个 DOM 节点、同一个类名：没有重挂，淡入也不会重播。
    expect(container.querySelector('[data-view="settings"]')).toBe(el)
    expect(slotOf('settings')).toBe(slot)
    expect(names()).toEqual(['settings'])
    expect(slotOf('settings').style.zIndex).toBe('')
  })

  it('a second navigation before the reveal lands on the latest branch', async () => {
    go({ kind: 'settings' })
    mount()
    go({ kind: 'search' })
    // settings 的分片始终没到：React 只会落定最新的一批 children。
    await arrive('search')
    await settle()
    expect(names()).toEqual(['search'])
  })

  it('going back to chat mid-flight releases the flag when the host unmounts', async () => {
    go({ kind: 'settings' })
    const pending = mount()
    await flush()
    expect(names()).toEqual([])
    expect(last(pending)).toBe(true)
    act(() => { root!.unmount() })
    root = null
    expect(last(pending)).toBe(false)
  })
})

describe('branchOf', () => {
  it('groups the kinds that render through one page', () => {
    expect(branchOf({ kind: 'search' })).toBe('search')
    expect(branchOf({ kind: 'settings' })).toBe('settings')
    expect(branchOf({ kind: 'about', settingsTab: 'about' })).toBe('settings')
    expect(branchOf({ kind: 'usage' })).toBe('usage')
    for (const kind of ['capability', 'knowledge', 'tools'] as const) expect(branchOf({ kind }), kind).toBe('centers')
    expect(branchOf(CHAT_VIEW)).toBe('chat')
  })

  it('splits the routines kind by its gates', () => {
    expect(branchOf({ kind: 'routines', runHistoryOf: 'r1' })).toBe('routines')
    expect(branchOf({ kind: 'routines', routineEditing: true })).toBe('routine-edit')
    expect(branchOf({ kind: 'routines', workflowEditing: true })).toBe(WORKFLOW_TASKS_UI ? 'workflow-edit' : 'routines')
    expect(branchOf({ kind: 'routines', workflowRunViewId: 'w1' })).toBe(WORKFLOW_TASKS_UI ? 'routine-run' : 'routines')
  })

  it('mirrors contentOf — same case labels, same gates', () => {
    const fnText = (name: string): string => {
      const start = host.indexOf(`function ${name}(`)
      expect(start, name).toBeGreaterThan(0)
      return host.slice(start, host.indexOf('\n}\n', start))
    }
    const contentOf = fnText('contentOf')
    const branch = fnText('branchOf')
    const casesOf = (text: string): string[] => Array.from(text.matchAll(/case '([a-z]+)'/g)).map((m) => m[1])
    // 顺序无关（两个 switch 各按自己的阅读顺序排），但集合必须一致。
    expect(casesOf(branch).sort()).toEqual(casesOf(contentOf).sort())
    // 门禁逐字相同：两处只要有一处改了条件，一个分支就会被当成另一个的同支。
    for (const gate of ['view.workflowRunViewId && WORKFLOW_TASKS_UI', 'view.routineEditing', 'view.workflowEditing && WORKFLOW_TASKS_UI']) {
      expect(contentOf).toContain(gate)
      expect(branch).toContain(gate)
    }
    // contentOf 渲染的正是那七个懒加载页面，一个不少（向导被两个分支共用）。
    // 每个分支都包 memo(lazy(…))：App 态扰动（流式 tick、侧栏灯）仍会重渲染
    // ViewHost，memo 在分支根短路，页面子树不陪跑（2026-12-18 级联根治）。
    const lazyPages = Array.from(host.matchAll(/^const (Lazy\w+) = memo\(lazy/gm)).map((m) => m[1])
    const rendered = new Set(Array.from(contentOf.matchAll(/<(Lazy\w+)/g)).map((m) => m[1]))
    expect([...rendered].sort()).toEqual(lazyPages.sort())
  })
})

describe('view hand-over, wiring', () => {
  it('keeps every view lazy and under Suspense', () => {
    expect(host.match(/^const Lazy\w+ = memo\(lazy\(\(\) => import\(/gm)?.length).toBe(7)
    // 裸 lazy 是回退：少 memo 就等于把无关 App 重渲染整棵灌进页面子树。
    expect(host.match(/^const Lazy\w+ = lazy\(/gm)?.length ?? 0).toBe(0)
    // 负扫：任何页面模块都不许静态 import（那会把它整棵子树放进首屏分片）。
    expect(host).not.toMatch(/^import .*'(?:\.\.\/(?:centers|routine|search|settings)\/|\.\/StatisticsPage)/m)
    expect(host).toContain('<Suspense fallback={null}>')
  })

  it('swaps slots in the same frame, and never hides the pending slot with visibility', () => {
    expect(host).toMatch(/function Revealed[\s\S]*?useLayoutEffect\(\(\) => \{\s*onReveal\(index\)/)
    // visibility:hidden 的盒子拿不到焦点——而视图挂载时会自动聚焦。
    expect(host).toContain("const PENDING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, opacity: 0, pointerEvents: 'none' }")
    expect(host).not.toMatch(/visibility:\s*'hidden'/)
    expect(host).toContain("const LEAVING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, zIndex: 1, pointerEvents: 'none' }")
    expect(host).toContain("const ENTERING_SLOT: React.CSSProperties = { ...VISIBLE_SLOT, zIndex: 2 }")
  })

  it('reads the store at reveal time, not from a render-time closure', () => {
    expect(host).toContain('useNavigationStore.getState().view')
    expect(host).toContain('VIEW_ENTER_HOLD_MS')
  })

  it('holds the outgoing view for at least the fade — and not much longer', () => {
    const fadeMs = Number.parseFloat(MOTION.base) * 1000
    expect(VIEW_ENTER_HOLD_MS).toBeGreaterThanOrEqual(fadeMs)
    expect(VIEW_ENTER_HOLD_MS).toBeLessThanOrEqual(fadeMs + 100)
    expect(motion).toContain('@keyframes pm-view-in { from { opacity: 0; } }')
    // 只动透明度、不留 fill mode：动画结束后元素上没有任何残留。
    const keyframe = motion.slice(motion.indexOf('@keyframes'), motion.indexOf('}', motion.indexOf('@keyframes')))
    expect(keyframe).not.toContain('transform')
    expect(motion).not.toContain('animation-fill-mode')
    expect(motion).toContain('animation: none;')
  })

  it('AppLayout keeps the chat column on screen while the host reports pending', () => {
    expect(layout).toContain('onPendingChange={setViewPending}')
    expect(layout).toContain("const [viewPending, setViewPending] = useState(false)")
    expect(layout).toContain("display: view.kind === 'chat' || viewPending ? 'flex' : 'none'")
    // 标题与视图同拍淡入，且换标题即换元素（动画才会重播）。
    expect(layout).toContain('className={VIEW_ENTER_CLASS}')
    expect(layout.indexOf('key={headerTitle}')).toBeLessThan(layout.indexOf('className={VIEW_ENTER_CLASS}'))
  })
})
