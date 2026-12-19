// @vitest-environment jsdom
// ── 骨架屏动效（2026-12-16 user「骨架屏需要有动效，现在是静态的」）──
// 推翻 2026-12-07 手感批次 C 的「无循环动画」裁定：--pm-skeleton 条以轻呼吸
// 脉动（opacity 1→0.45→1，1.8s ease-in-out）表达「在等」，而非 shimmer 扫光。
// 样式按 press.ts 配方注入（每 document 一次、typeof document 守卫、
// prefers-reduced-motion 折叠）。真挂载钉住：样式表在、条带类、无障碍语义
// 不动（role="status" 单 live region、条 aria-hidden）。
import React, { act } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRoot } from 'react-dom/client'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Skeleton, SkeletonBar } from '../src/renderer/src/components/common/Skeleton'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('skeleton motion, rendered', () => {
  let container: HTMLDivElement
  let root: ReturnType<typeof createRoot> | null = null

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
  })
  afterEach(async () => {
    if (root) await act(async () => { root!.unmount() })
    container.remove()
    root = null
  })

  const mount = async (el: React.ReactElement): Promise<void> => {
    root = createRoot(container)
    await act(async () => { root!.render(el) })
  }

  it('mounting a Skeleton injects the motion sheet once (keyframes + reduced-motion collapse)', () => {
    // 注入在模块导入时（press.ts 配方），组件挂载不新增 style 节点；
    // 本文件顶部 import Skeleton 已触发注入，这里验证「在、恰一份、形态对」。
    return mount(React.createElement(Skeleton, { variant: 'text', lines: 3 })).then(() => {
      const sheets = [...document.querySelectorAll('style')].filter((s) => s.textContent?.includes('pm-skeleton-pulse'))
      expect(sheets.length).toBe(1)
      const css = sheets[0].textContent ?? ''
      expect(css).toMatch(/@keyframes pm-skeleton-pulse/)
      expect(css).toMatch(/animation: pm-skeleton-pulse 1\.8s ease-in-out infinite/)
      // prefers-reduced-motion 下动效必须折叠（仓库动效红线，press.ts 同款）
      expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none !important/)
      // 再挂一个实例不重复注入（模块级守卫）
      return mount(React.createElement(Skeleton, { variant: 'rows' })).then(() => {
        const after = [...document.querySelectorAll('style')].filter((s) => s.textContent?.includes('pm-skeleton-pulse'))
        expect(after.length).toBe(1)
      })
    })
  })

  it('every bar carries the motion class; a11y semantics stay intact', async () => {
    await mount(React.createElement(Skeleton, { variant: 'text', lines: 4, label: '加载中' }))
    const bars = container.querySelectorAll('.pm-skeleton-bar')
    expect(bars.length).toBe(4)
    for (const bar of bars) expect(bar.getAttribute('aria-hidden')).toBe('true')
    const status = container.querySelector('[role="status"]')
    expect(status).toBeTruthy()
    expect(status?.getAttribute('aria-busy')).toBe('true')
    expect(status?.textContent).toContain('加载中')
  })

  it('bespoke compositions (SkeletonBar as children) pulse too', async () => {
    await mount(
      React.createElement(
        Skeleton,
        { label: '加载中' },
        React.createElement(SkeletonBar, { width: 96, height: 26 }),
      ),
    )
    expect(container.querySelectorAll('.pm-skeleton-bar').length).toBe(1)
  })
})

describe('skeleton motion, source pins', () => {
  it('the sheet is injected at module scope with the node-env guard (press.ts recipe)', () => {
    const src = read('src/renderer/src/components/common/Skeleton.tsx')
    expect(src).toMatch(/if \(typeof document !== 'undefined' && !motionInjected\)/)
    expect(src).toContain("className={SKELETON_BAR_CLASS}")
    // 脉动是 opacity-only（对话圆点 blink 同语言）；负扫禁止 shimmer 扫光形态
    expect(src).toMatch(/opacity: 0\.45/)
    expect(src).not.toMatch(/background-position|linear-gradient[\s\S]*skeleton/i)
    expect(src).not.toMatch(/animation-direction: reverse|translateX/)
  })
})
