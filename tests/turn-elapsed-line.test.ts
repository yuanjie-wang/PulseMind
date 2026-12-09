// @vitest-environment jsdom
// ── 「执行中，已运行 X」行的首拍对表（2026-12-09）──
// 挂载（进下钻/切子会话）时 lastTick 还是 null，读数按 0 秒画，等 interval 的
// 第一个 1s 才跳到真值——进视图的第一秒看起来像「重新计时」（与主对话徽章的
// 激活重播同病：都是「锚点落定晚于产生时刻」这一口病根，修法都是重臂时先排
// 一枚 0ms 定时器立即落拍）。真渲染 + 假时钟钉住：首拍即真值、逐秒推进、
// 暂停冻结、恢复不归零、坏起点整行不画。
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { TurnElapsedLine } from '../src/renderer/src/components/chat/TurnElapsedLine'
import { TranslationProvider } from '../src/renderer/src/i18n/useTranslation'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const T0 = new Date('2026-12-09T10:00:00').getTime()

const wrap = (child: React.ReactElement): React.ReactElement =>
  React.createElement(TranslationProvider, { initialLocale: 'zh' }, child)

describe('TurnElapsedLine, rendered', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount() })
    root = null
    container.remove()
    vi.useRealTimers()
  })

  const mount = async (props: { startedAt?: string; paused?: boolean }): Promise<void> => {
    root = createRoot(container)
    await act(async () => { root!.render(wrap(React.createElement(TurnElapsedLine, props))) })
  }
  const text = (): string => document.querySelector('[data-pm-turn-elapsed]')?.textContent ?? ''

  it('the first beat shows the true elapsed, not 0秒 (2026-12-09 mount flash)', async () => {
    await mount({ startedAt: new Date(T0 - 5_000).toISOString() })
    // 0ms 定时器先落拍：不等 interval 的第一个 1s，读数直接是 5s。
    await act(async () => { vi.advanceTimersByTime(0) })
    expect(text()).toContain('5秒')
    // interval 逐秒推进；跨分钟不进位（与 formatDurationHms 的截断口径一致）。
    await act(async () => { vi.advanceTimersByTime(1_000) })
    expect(text()).toContain('6秒')
    await act(async () => { vi.advanceTimersByTime(59_000) })
    expect(text()).toContain('1分钟5秒')
  })

  it('pausing freezes the reading; resuming recomputes from the start, never from zero', async () => {
    await mount({ startedAt: new Date(T0 - 8_000).toISOString() })
    await act(async () => { vi.advanceTimersByTime(0) })
    expect(text()).toContain('执行中，已运行 8秒')
    // 暂停 = 拆表：读数冻在最后一次落拍，时间照走它不前进。
    await act(async () => { root!.render(wrap(React.createElement(TurnElapsedLine, { startedAt: new Date(T0 - 8_000).toISOString(), paused: true }))) })
    expect(text()).toContain('已暂停，已运行 8秒')
    await act(async () => { vi.advanceTimersByTime(30_000) })
    expect(text()).toContain('已暂停，已运行 8秒')
    // 恢复 = 重臂：立即对表回到真值，不从 0 重新起算。
    await act(async () => { root!.render(wrap(React.createElement(TurnElapsedLine, { startedAt: new Date(T0 - 8_000).toISOString() }))) })
    await act(async () => { vi.advanceTimersByTime(0) })
    expect(text()).toContain('执行中，已运行 38秒')
  })

  it('a missing or unparsable startedAt renders nothing', async () => {
    await mount({})
    expect(document.querySelector('[data-pm-turn-status]')).toBeNull()
    await mount({ startedAt: 'not-a-date' })
    expect(document.querySelector('[data-pm-turn-status]')).toBeNull()
  })
})
