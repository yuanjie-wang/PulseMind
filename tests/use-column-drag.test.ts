// @vitest-environment jsdom
// Column-divider drag gesture: pointer capture, single-pointer ownership,
// cancellation on buttons=0, direction sign, body skin class, and unmount cleanup.
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useColumnDrag } from '../src/renderer/src/hooks/useColumnDrag'

let host: HTMLDivElement
let root: ReturnType<typeof createRoot> | null = null
let api: ReturnType<typeof useColumnDrag> | null = null

function Probe({ direction = 1, start = 200 }: { direction?: 1 | -1; start?: number }): React.ReactElement {
  const drag = useColumnDrag({
    getStartWidth: () => start,
    direction,
    clamp: (n) => Math.max(120, Math.min(600, n)),
    apply: applyMock,
  })
  api = drag
  return React.createElement('div', { ref: (el) => { if (el) element = el } })
}

let applyMock: ReturnType<typeof vi.fn>
let element: HTMLDivElement | null = null
let captureMock: ReturnType<typeof vi.fn>

const pointer = (over: Partial<Record<string, unknown>> = {}): React.PointerEvent<HTMLDivElement> =>
  ({
    button: 0,
    pointerId: 1,
    clientX: 0,
    buttons: 1,
    currentTarget: { setPointerCapture: captureMock },
    ...over,
  }) as unknown as React.PointerEvent<HTMLDivElement>

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  applyMock = vi.fn()
  element = null
  captureMock = vi.fn()
  api = null
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  host?.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(props: { direction?: 1 | -1; start?: number } = {}): Promise<void> {
  await act(async () => {
    root = createRoot(host)
    root.render(React.createElement(Probe, props))
  })
}

describe('useColumnDrag', () => {
  it('captures the pointer on left-button down and publishes clamped widths on move', async () => {
    await mount({ direction: 1, start: 200 })
    expect(api?.dragging).toBe(false)
    expect(document.body.classList.contains('pm-col-dragging')).toBe(false)

    // Non-primary button is ignored entirely.
    act(() => api!.onPointerDown(pointer({ button: 2 })))
    expect(api!.dragging).toBe(false)
    expect(captureMock).not.toHaveBeenCalled()

    act(() => api!.onPointerDown(pointer({ pointerId: 5, clientX: 100 })))
    expect(api!.dragging).toBe(true)
    expect(captureMock).toHaveBeenCalledWith(5)
    expect(document.body.classList.contains('pm-col-dragging')).toBe(true)

    // Another pointer's move/up is ignored; a hover with buttons=0 ends the drag.
    act(() => api!.onPointerMove(pointer({ pointerId: 6, clientX: 300 })))
    expect(applyMock).not.toHaveBeenCalled()
    act(() => api!.onPointerMove(pointer({ pointerId: 5, clientX: 150 })))
    expect(applyMock).toHaveBeenLastCalledWith(250)
    act(() => api!.onPointerMove(pointer({ pointerId: 5, clientX: 1000 })))
    expect(applyMock).toHaveBeenLastCalledWith(600)
    act(() => api!.onPointerUp(pointer({ pointerId: 6 })))
    expect(api!.dragging).toBe(true)

    act(() => api!.onPointerMove(pointer({ pointerId: 5, buttons: 0 })))
    expect(api!.dragging).toBe(false)
    expect(document.body.classList.contains('pm-col-dragging')).toBe(false)
    act(() => api!.onPointerMove(pointer({ pointerId: 5, clientX: 500 })))
    expect(applyMock).toHaveBeenCalledTimes(2)
  })

  it('applies the direction sign and ends cleanly on pointerup (including unmatched cases)', async () => {
    await mount({ direction: -1, start: 300 })
    act(() => api!.onPointerDown(pointer({ pointerId: 2, clientX: 400 })))
    act(() => api!.onPointerMove(pointer({ pointerId: 2, clientX: 500 })))
    expect(applyMock).toHaveBeenLastCalledWith(200)
    act(() => api!.onPointerUp(pointer({ pointerId: 2 })))
    expect(api!.dragging).toBe(false)
    expect(document.body.classList.contains('pm-col-dragging')).toBe(false)

    // pointerup without an active drag is a no-op; moves before any drag too.
    act(() => api!.onPointerMove(pointer()))
    act(() => api!.onPointerUp(pointer()))
    expect(api!.dragging).toBe(false)
    expect(applyMock).toHaveBeenCalledTimes(1)
  })

  it('removes the body class when unmounted mid-drag', async () => {
    await mount()
    act(() => api!.onPointerDown(pointer()))
    expect(document.body.classList.contains('pm-col-dragging')).toBe(true)
    act(() => root!.unmount())
    root = null
    expect(document.body.classList.contains('pm-col-dragging')).toBe(false)
    expect(element).not.toBeNull()
  })
})
