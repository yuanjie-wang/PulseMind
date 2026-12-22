// @vitest-environment jsdom
// 「回到底部」圆钮上的新消息计数（components/chat/use-tail-arrivals.ts，2026-12-22）：
// 只在「离开底部」期间、列表增长时累加；在原地生长的段不算；换会话重新基线；回到
// 底部清零。规则是 hook，用一个小宿主组件在 jsdom 里推动。
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, it, expect, afterEach } from 'vitest'
import { useTailArrivals } from '../src/renderer/src/components/chat/use-tail-arrivals'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let lastValue = 0
let root: ReturnType<typeof createRoot> | null = null

function Host({ count, away, resetKey }: { count: number; away: boolean; resetKey: string }): null {
  lastValue = useTailArrivals(count, away, resetKey)
  return null
}

function mount(props: { count: number; away: boolean; resetKey: string }): (next: typeof props) => void {
  const container = document.createElement('div')
  root = createRoot(container)
  const render = (p: typeof props): void => act(() => root!.render(React.createElement(Host, p)))
  render(props)
  return render
}

describe('useTailArrivals', () => {
  afterEach(() => {
    if (root) act(() => root!.unmount())
    root = null
    lastValue = 0
  })

  it('在底部时增长不计数；离开底部后增长按差值累加', () => {
    const render = mount({ count: 5, away: false, resetKey: 'c1' })
    expect(lastValue).toBe(0)
    render({ count: 6, away: false, resetKey: 'c1' })
    expect(lastValue).toBe(0)
    render({ count: 6, away: true, resetKey: 'c1' })
    render({ count: 8, away: true, resetKey: 'c1' })
    expect(lastValue).toBe(2)
    render({ count: 9, away: true, resetKey: 'c1' })
    expect(lastValue).toBe(3)
  })

  it('回到底部清零；换会话重新基线不计数', () => {
    const render = mount({ count: 3, away: true, resetKey: 'a' })
    render({ count: 5, away: true, resetKey: 'a' })
    expect(lastValue).toBe(2)
    render({ count: 5, away: false, resetKey: 'a' })
    expect(lastValue).toBe(0)
    render({ count: 5, away: true, resetKey: 'a' })
    render({ count: 40, away: true, resetKey: 'b' })
    expect(lastValue).toBe(0)
  })

  it('列表缩短（不在本 hook 的语义内）不产生负数', () => {
    const render = mount({ count: 10, away: true, resetKey: 'a' })
    render({ count: 4, away: true, resetKey: 'a' })
    expect(lastValue).toBe(0)
  })
})
