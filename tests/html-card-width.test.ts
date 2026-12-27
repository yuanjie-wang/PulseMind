// @vitest-environment jsdom
// ── The HTML artifact card's width hug (2026-12-27) ──
// 高度自适应修完后的宽度半边：帧在 pm-html-card-height 消息里同时上报 ink
// 宽度，卡片按它收窄（贴内容），不再默认撑满转写列。本文件真挂载卡片、以
// 帧身份 postMessage，钉住：首次上报即贴；小幅回缩被滞回吞掉（帧在视口 V
// 处可以合法报出 V-2——根边框——或 V-15——帧滚动条——照单全收会把卡片一路
// 缩到下限）；增长不阻尼（溢出内容要能撑宽，显示仍被列宽钳住）；下限钳
// 制；只认自己 iframe 的消息。
import React, { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRoot } from 'react-dom/client'
import { HtmlArtifactCard } from '../src/renderer/src/components/chat/HtmlArtifactCard'

vi.mock('../src/renderer/src/i18n', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/renderer/src/i18n/useTranslation', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('../src/renderer/src/stores/previewPaneStore', () => ({ openInPreviewPane: vi.fn() }))

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const CARD_MIN_WIDTH = 120

type Mounted = {
  container: HTMLElement
  rootEl: HTMLElement
  iframe: HTMLIFrameElement
  post: (data: unknown) => void
  postFrom: (source: Window | null, data: unknown) => void
  unmount: () => void
}

function mountCard(): Mounted {
  const container = document.createElement('div')
  document.body.appendChild(container)
  let root: ReturnType<typeof createRoot> | null = null
  act(() => {
    root = createRoot(container)
    root.render(React.createElement(HtmlArtifactCard, { code: '<p>hi</p>', streaming: false }))
  })
  const rootEl = container.querySelector('[data-html-artifact-card]') as HTMLElement
  const iframe = container.querySelector('iframe') as HTMLIFrameElement
  const postFrom = (source: Window | null, data: unknown): void => {
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source, data }))
    })
  }
  return {
    container,
    rootEl,
    iframe,
    post: (data: unknown) => postFrom(iframe.contentWindow as Window | null, data),
    postFrom,
    unmount: () =>
      act(() => {
        root?.unmount()
      }),
  }
}

let mounted: Mounted | null = null
const card = (): Mounted => (mounted ??= mountCard())

afterEach(() => {
  mounted?.unmount()
  mounted?.container.remove()
  mounted = null
})

describe('html card width hug (2026-12-27)', () => {
  it('starts full-column and hugs the first reported ink width', () => {
    const c = card()
    expect(c.rootEl.style.width).toBe('')
    c.post({ type: 'pm-html-card-height', height: 60, width: 300 })
    expect(c.rootEl.style.width).toBe('300px')
    // The height arm rides the same message, unchanged.
    expect(c.iframe.style.height).toBe('60px')
  })

  it('damps sub-hysteresis shrinks (border/scrollbar feedback), lets real hugs through', () => {
    const c = card()
    c.post({ type: 'pm-html-card-height', height: 60, width: 300 })
    expect(c.rootEl.style.width).toBe('300px')
    // -2px is the root border eating the viewport; applying it feeds a
    // runaway (report < width → narrower viewport → report < width …) —
    // the hysteresis must swallow it.
    c.post({ type: 'pm-html-card-height', height: 60, width: 298 })
    expect(c.rootEl.style.width).toBe('300px')
    c.post({ type: 'pm-html-card-height', height: 60, width: 281 })
    expect(c.rootEl.style.width).toBe('300px') // -19 < 24 → still damped
    c.post({ type: 'pm-html-card-height', height: 60, width: 276 })
    expect(c.rootEl.style.width).toBe('276px') // -24 → a genuine hug applies
  })

  it('grows without damping — overflowing content widens the card', () => {
    const c = card()
    c.post({ type: 'pm-html-card-height', height: 60, width: 300 })
    c.post({ type: 'pm-html-card-height', height: 60, width: 301 })
    expect(c.rootEl.style.width).toBe('301px')
    c.post({ type: 'pm-html-card-height', height: 60, width: 2000 })
    // Stored beyond the viewport is fine: max-width:100% still clamps display.
    expect(c.rootEl.style.width).toBe('2000px')
    expect(c.rootEl.style.maxWidth).toBe('100%')
  })

  it('keeps the full column when ink fills the viewport — full-bleed/overflow is not a hug', () => {
    const c = card()
    c.post({ type: 'pm-html-card-height', height: 60, width: 900, vw: 900 })
    expect(c.rootEl.style.width).toBe('') // width:100% — and it keeps tracking the column on resize
    c.post({ type: 'pm-html-card-height', height: 60, width: 2000, vw: 900 })
    expect(c.rootEl.style.width).toBe('') // overflow clamps via max-width, never stores a px hug
  })

  it('drops shrink reports measured at a viewport far from the rendered width (stale layout)', () => {
    const c = card()
    c.post({ type: 'pm-html-card-height', height: 60, width: 300 })
    expect(c.rootEl.style.width).toBe('300px')
    // jsdom has no layout — stand in for the rendered width the gate reads.
    ;(c.rootEl as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
      ({ width: 300 } as DOMRect)
    // A leftover measurement from a viewport the card already moved off
    // (reproduced in real Chromium: it re-cramps the frame and freezes the
    // hug there forever) must be dropped.
    c.post({ type: 'pm-html-card-height', height: 60, width: 120, vw: 118 })
    expect(c.rootEl.style.width).toBe('300px')
    // A scrollbar-distance viewport still votes (hysteresis damps its dip).
    c.post({ type: 'pm-html-card-height', height: 60, width: 284, vw: 284 })
    expect(c.rootEl.style.width).toBe('300px') // -16 < 24 → damped, not frozen
    // Content re-wrapping at the stored viewport still descends normally.
    c.post({ type: 'pm-html-card-height', height: 60, width: 220, vw: 300 })
    expect(c.rootEl.style.width).toBe('220px')
  })

  it('clamps to the floor and reads reports that carry height only', () => {
    const c = card()
    c.post({ type: 'pm-html-card-height', height: 60, width: 5 })
    expect(c.rootEl.style.width).toBe(`${CARD_MIN_WIDTH}px`)
    // An old frame (pre-width script) posts without width: height only.
    c.post({ type: 'pm-html-card-height', height: 90 })
    expect(c.iframe.style.height).toBe('90px')
    expect(c.rootEl.style.width).toBe(`${CARD_MIN_WIDTH}px`)
  })

  it('ignores messages that are not from its own iframe', () => {
    const c = card()
    c.postFrom(window, { type: 'pm-html-card-height', height: 60, width: 555 })
    expect(c.rootEl.style.width).toBe('')
    expect(c.iframe.style.height).toBe('280px') // CARD_DEFAULT_HEIGHT untouched
  })
})
