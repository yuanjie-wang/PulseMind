// @vitest-environment jsdom
// ── 任务中心的「数字同事」分区（2026-12-22，主动工作（一））──
// ColleaguesSection 是纯展示组件（数据进、回调出，本文件不做 IPC），所以能在
// jsdom 里真挂一遍，钉的是用户真正会碰到的行为：只按「接了活的专家」出卡、
// 24 小时统计只计入该同事自己的任务、任务行的开关与运行各回各的回调。挂载
// 例程与 assistant-transcript-alignment 同款（createRoot + act + antd 需要的
// matchMedia/ResizeObserver 垫片）。
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ColleaguesSection, type ColleaguesSectionProps } from '../src/renderer/src/components/routine/ColleaguesSection'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'
import type { Routine, RoutineRun } from '../src/shared/types/routine'

const h = React.createElement
const routine = (over: Partial<Routine> & Pick<Routine, 'id' | 'name'>): Routine => ({
  description: '', prompt: 'p', enabled: true, createdAt: '', updatedAt: '', ...over,
})
const run = (id: string, routineId: string, status: RoutineRun['status'], startedAt: string): RoutineRun =>
  ({ id, routineId, status, trigger: 'schedule', startedAt }) as RoutineRun

let container: HTMLDivElement | null = null
let root: Root | null = null

function wrapped(element: React.ReactElement): React.ReactElement {
  return h(TranslationProvider, { initialLocale: 'zh' }, element)
}

async function mount(element: React.ReactElement): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root!.render(wrapped(element)) })
}

async function unmount(): Promise<void> {
  if (!root) return
  await act(async () => { root!.unmount() })
  container?.remove()
  root = null
  container = null
}

const click = (el: Element): Promise<void> => act(async () => { (el as HTMLElement).click() })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation(() => ({
    matches: false, addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  })))
  vi.stubGlobal('ResizeObserver', class { observe(): void { /* noop */ } unobserve(): void { /* noop */ } disconnect(): void { /* noop */ } })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number)
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
})

afterEach(async () => {
  await unmount()
  vi.unstubAllGlobals()
})

describe('ColleaguesSection', () => {
  const experts = [
    { id: 'e1', name: '小财', description: '负责发票与报销' },
    { id: 'e2', name: '小研', description: '负责竞品跟踪' },
    { id: 'e3', name: '没接活的人' },
  ]
  const tasks = [
    routine({ id: 'r1', name: '整理发票', expertId: 'e1', schedule: { cron: '0 9 * * *', catchUp: 'once' } }),
    routine({ id: 'r2', name: '盯竞品价格', expertId: 'e2', enabled: false }),
    routine({ id: 'r3', name: '无主的普通任务' }),
  ]
  const noop = (): void => {}
  const section = (over: Partial<ColleaguesSectionProps>): React.ReactElement =>
    h(ColleaguesSection, { experts, routines: tasks, recentRuns: [], onToggle: noop, onRun: noop, onAssign: noop, onOpen: noop, ...over })

  it('没有任何任务绑定专家时整块不渲染', async () => {
    await mount(section({ routines: [tasks[2]] }))
    expect(container!.querySelector('[data-section="colleagues"]')).toBeNull()
    expect(container!.textContent).toBe('')
  })

  it('一位接了活的同事一张卡；没接活的专家不出现；未绑定专家的任务不出现', async () => {
    await mount(section({}))
    const cards = [...container!.querySelectorAll('[data-colleague]')]
    expect(cards.map((c) => c.getAttribute('data-colleague'))).toEqual(['e1', 'e2'])
    expect(cards[0].textContent).toContain('小财')
    expect(cards[0].textContent).toContain('负责发票与报销')
    expect(cards[0].textContent).toContain('整理发票')
    expect(container!.textContent).not.toContain('没接活的人')
    expect(container!.textContent).not.toContain('无主的普通任务')
    expect(cards[0].textContent).toContain('过去 24 小时没有运行')
  })

  it('24 小时运行统计、失败数与最近一次状态都只计入该同事自己的任务', async () => {
    await mount(section({
      recentRuns: [
        run('run1', 'r1', 'success', '2026-12-22T01:00:00.000Z'),
        run('run2', 'r1', 'failed', '2026-12-22T02:00:00.000Z'),
        run('run3', 'r2', 'success', '2026-12-22T03:00:00.000Z'), // 另一位同事的任务
        run('run4', 'r3', 'success', '2026-12-22T04:00:00.000Z'), // 无主任务：不归任何人
      ],
    }))
    const card = (id: string): string => container!.querySelector(`[data-colleague="${id}"]`)!.textContent ?? ''
    expect(card('e1')).toContain('过去 24 小时运行 2 次')
    expect(card('e1')).toContain('失败 1 次')
    expect(card('e1')).toContain('最近一次：失败')
    expect(card('e2')).toContain('过去 24 小时运行 1 次')
    expect(card('e2')).toContain('最近一次：成功')
    expect(card('e2')).not.toContain('失败')
  })

  it('任务行：打开、布置任务、开关、立即运行各回各的回调；停用的任务不能立即运行', async () => {
    const onToggle = vi.fn()
    const onRun = vi.fn()
    const onAssign = vi.fn()
    const onOpen = vi.fn()
    await mount(section({ onToggle, onRun, onAssign, onOpen }))
    const card = container!.querySelector('[data-colleague="e1"]')!
    await click(card.querySelector('[data-action="colleague-task-open"]')!)
    expect(onOpen).toHaveBeenCalledWith(tasks[0])
    await click(card.querySelector('[data-action="colleague-assign"]')!)
    expect(onAssign).toHaveBeenCalledWith('e1')

    // 有定时的任务才出开关（开关管的是「到点要不要跑」，纯手动任务没有可拨的）。
    const switches = card.querySelectorAll('button[role="switch"]')
    expect(switches).toHaveLength(1)
    await click(switches[0])
    expect(onToggle).toHaveBeenCalledWith(tasks[0], false)

    const runButtons = card.querySelectorAll('button[aria-label]')
    expect(runButtons).toHaveLength(1)
    await click(runButtons[0])
    expect(onRun).toHaveBeenCalledWith(tasks[0])

    // 停用的任务：没有定时 → 没有开关；立即运行按钮禁用。
    const disabledCard = container!.querySelector('[data-colleague="e2"]')!
    expect(disabledCard.querySelectorAll('button[role="switch"]')).toHaveLength(0)
    expect((disabledCard.querySelector('button[aria-label]') as HTMLButtonElement).disabled).toBe(true)
    await click(disabledCard.querySelector('button[aria-label]')!)
    expect(onRun).toHaveBeenCalledTimes(1)
  })
})
