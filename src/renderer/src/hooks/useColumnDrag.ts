// ── Column-divider drag (2026-10-26) ──
// The pointer gesture shared by the sidebar's and the 工作区 tree's drag
// handles: capture the pointer, track one axis, publish the clamped width.
// The two guards the workbench pane's handle paid for first are carried
// over: a canceled drag fires no pointerup, so a `buttons === 0` move ends
// it (a plain HOVER over the handle would otherwise keep resizing), and
// only the pointer that STARTED the drag may end it (a second pointer's
// pointerup must not).
//
// Deliberately not folded back into WorkbenchPane: its drag also throttles
// and pushes the pane width to BrowserService while the browser tab is
// frontmost — that IPC contract stays where it is.

import { useCallback, useEffect, useRef, useState } from 'react'

// 拖拽中的全局皮肤（手感批次 E，2026-12-05）：body 挂 pm-col-dragging 期间，
// 光标锁列调整形、文本选区禁用——拖分隔条扫过正文时不再拖出一片蓝色选区。
// 一处注入，五个消费方（sidebar / tree / wizard assist / run panel / popout
// explorer）共享。注入一次（press.ts 同模式：typeof document guard，vitest
// node 环境与逻辑级 import 都是 no-op）。
const DRAG_FEEDBACK_CSS = `
body.pm-col-dragging { cursor: col-resize; user-select: none; -webkit-user-select: none; }
body.pm-col-dragging * { cursor: col-resize !important; }
`

let dragCssInjected = false
if (typeof document !== 'undefined' && !dragCssInjected) {
  const el = document.createElement('style')
  el.textContent = DRAG_FEEDBACK_CSS
  document.head.appendChild(el)
  dragCssInjected = true
}

interface Options {
  /** Width at pointerdown, read live (getState) so a stale closure never seeds the drag. */
  getStartWidth: () => number
  /** +1: handle on the left edge, rightward travel grows (sidebar). -1: handle on the right edge, leftward travel grows (tree divider). */
  direction: 1 | -1
  /** Clamp against the live container (measured inside the closure). */
  clamp: (desired: number) => number
  /** Publish the clamped width (a store write per move). */
  apply: (next: number) => void
}

export function useColumnDrag({ getStartWidth, direction, clamp, apply }: Options): {
  dragging: boolean
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void
  onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void
  onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void
} {
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  // Latest options via ref so the returned handlers keep a stable identity:
  // AppLayout memoizes its sidebar slot and an inline options object per render
  // would otherwise rebuild that slot on every streaming tick.
  const optsRef = useRef({ getStartWidth, direction, clamp, apply })
  optsRef.current = { getStartWidth, direction, clamp, apply }

  // body 类随 dragging 同步（unmount 一并清掉）：五个消费方的 handle 结构
  // 各异，全局类是它们共享的强调通道——handle 各自的高亮留待有共同类名再做。
  useEffect(() => {
    if (typeof document === 'undefined') return
    document.body.classList.toggle('pm-col-dragging', dragging)
    return () => { document.body.classList.remove('pm-col-dragging') }
  }, [dragging])

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    drag.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: optsRef.current.getStartWidth() }
    e.currentTarget.setPointerCapture(e.pointerId)
    setDragging(true)
  }, [])
  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    if (e.buttons === 0) {
      drag.current = null
      setDragging(false)
      return
    }
    const { direction, clamp, apply } = optsRef.current
    apply(clamp(d.startWidth + direction * (e.clientX - d.startX)))
  }, [])
  const onPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>): void => {
    if (drag.current && e.pointerId !== drag.current.pointerId) return
    drag.current = null
    setDragging(false)
  }, [])

  return { dragging, onPointerDown, onPointerMove, onPointerUp }
}
