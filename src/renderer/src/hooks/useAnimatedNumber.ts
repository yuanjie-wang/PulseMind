import { useEffect, useRef, useState } from 'react'

// ── Number count-up (手感批次 B, 2026-12-05) ──
// 动机：计划图头部的进度条 width 有 0.3s CSS 过渡，旁边的 settled/N 计数却
// 瞬跳——条在平滑移动、数字瞬间 +1，两种步调不同步。回合统计的 token 数同
// 理：turnStats 在回合落定瞬间从无到有，数字一次性砸出来。
//
// 契约：
// - 挂载即有值：只有 `since`（数据落定时刻）距 now ≤ FRESH_MS 才从 0 滚到目
//   标——历史水合（打开旧会话/旧计划）不动画，与 motion.tsx 的「history
//   hydration never animates」同一原则。since 缺省 = 无法证明新鲜 = 直显。
// - 挂载后 target 变化：从当前显示值 tween 到新值（中途 retween 短尾续接）。
// - prefers-reduced-motion：任何时刻直接跳终值。motion.tsx 的全局 CSS 兜底
//   压不到 JS rAF，这里自己查 matchMedia。
//
// UI 微交互：探针 territory，不设单测（tests 无 renderHook 先例，node 无
// rAF）；now/schedule/cancel/prefersReducedMotion 注入点留给将来的探针。
// 惰性初始化只读一次时钟、不触 DOM——node/严格模式双跑安全。

const FRESH_MS = 15_000
export const DEFAULT_TWEEN_MS = 450

export interface AnimatedNumberOptions {
  /** 数据落定时刻（epoch ms 或 ISO）。新鲜（≤15s）才允许挂载 count-up。 */
  since?: string | number
  /** 单程时长（默认 450ms）。≤0 = 永远直跳。 */
  durationMs?: number
  /** 注入点（探针/测试用）。 */
  now?: () => number
  schedule?: (cb: () => void) => number
  cancel?: (handle: number) => void
  prefersReducedMotion?: () => boolean
}

const easeOutCubic = (t: number): number => 1 - (1 - t) ** 3

const tsOf = (v: string | number): number => (typeof v === 'number' ? v : Date.parse(v))

const defaultReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

export function useAnimatedNumber(target: number, opts: AnimatedNumberOptions = {}): number {
  const { since, now = Date.now } = opts
  // 惰性初始化：新鲜才从 0 起滚（首帧就是 0，无「先显终值再跳回」的闪动）；
  // 不新鲜直接终值。
  const [display, setDisplay] = useState(() =>
    since != null && Number.isFinite(target) && now() - tsOf(since) <= FRESH_MS ? 0 : target
  )
  const shownRef = useRef(display)
  const optsRef = useRef(opts)
  const handleRef = useRef<number | null>(null)
  // latest-ref：同步挪进 effect（react-hooks/refs 不允许 render 期间写 ref）。
  // 本 effect 声明在主 effect 之前，同一轮 effect 阶段先同步、后读——tween
  // 起点与 opts 不会滞后一帧。无依赖数组：每次 render 跑两个赋值，开销可略。
  useEffect(() => {
    shownRef.current = display
    optsRef.current = opts
  })

  useEffect(() => {
    const o = optsRef.current
    const nowFn = o.now ?? Date.now
    const schedule = o.schedule ?? ((cb: () => void) => window.requestAnimationFrame(cb))
    const cancel = o.cancel ?? ((h: number) => window.cancelAnimationFrame(h))
    const reduced = o.prefersReducedMotion ?? defaultReducedMotion

    const stop = (): void => {
      if (handleRef.current != null) {
        cancel(handleRef.current)
        handleRef.current = null
      }
    }
    const jump = (): void => {
      stop()
      shownRef.current = target
      setDisplay(target)
    }

    if (!Number.isFinite(target) || reduced()) {
      jump()
      return
    }
    const from = shownRef.current
    if (from === target) return
    stop()
    const duration = o.durationMs ?? DEFAULT_TWEEN_MS
    if (duration <= 0) {
      jump()
      return
    }
    const start = nowFn()
    const step = (): void => {
      const t = Math.min((nowFn() - start) / duration, 1)
      const value = from + (target - from) * easeOutCubic(t)
      shownRef.current = value
      setDisplay(value)
      handleRef.current = t < 1 ? schedule(step) : null
    }
    handleRef.current = schedule(step)
    return stop
  }, [target])

  return display
}
