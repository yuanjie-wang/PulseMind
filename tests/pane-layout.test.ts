import { describe, it, expect } from 'vitest'
import {
  PANE_BORDER_WIDTH,
  PANE_DEFAULT_VIEWPORT,
  PANE_DEFAULT_ZOOM,
  PANE_DEVICE_PRESETS,
  PANE_TOOLBAR_HEIGHT,
  PANE_VIEWPORT_MAX,
  PANE_VIEWPORT_MIN,
  PANE_ZOOM_PRESETS,
  clampPaneWidth,
  defaultPaneWidth,
  normalizeAddressBarInput,
  paneDeviceOf,
  paneDisplayGeometry,
  paneZoomFor,
  webviewAspect,
  webviewBox,
  webviewSlotGeometry,
  zoomForWidth,
} from '../src/shared/browser/pane'

// Renderer-measured chrome height in these geometry fixtures (the DOM slot
// subtraction now lives in BrowserPaneChrome, not in a shared constant).
const CHROME = 100

describe('pane width clamp', () => {
  it('defaults to 30% of the chat area', () => {
    expect(defaultPaneWidth(1300)).toBe(390)
  })
  it('clamps to [320, chat area − 320] (fixed chat floor, 2026-10-30)', () => {
    expect(clampPaneWidth(100, 1300)).toBe(320)
    expect(clampPaneWidth(5000, 1300)).toBe(980)
    expect(clampPaneWidth(520, 1300)).toBe(520)
  })
  it('chat floor is a fixed 320px, not a ratio — wide windows give the pane the whole delta', () => {
    // 60% of 2000 would be 1200; the fixed floor hands the pane 1680.
    expect(clampPaneWidth(5000, 2000)).toBe(1680)
  })
  it('never clamps below the minimum even on a tiny chat area', () => {
    expect(clampPaneWidth(280, 400)).toBe(320)
  })
})

describe('webview 16:9 box', () => {
  it('insets one px past the divider AND one px off each edge, derives height, centers below the chrome', () => {
    const box = webviewBox(520, 48, 852, CHROME)
    // The pane's 1px left border (the chat/pane divider) is renderer DOM; keep
    // the historical guard so the display box starts a full px past the divider
    // and stops a px short of the right edge: width = pane − 3 (divider + one
    // clear px per side), height 16:9.
    expect(box.x).toBe(PANE_BORDER_WIDTH * 2)
    expect(box.width).toBe(517) // 520 - 1px divider - 1px inset per side
    expect(box.height).toBe(291) // 517 * 9/16
    expect(box.x + box.width).toBe(519) // right edge inset from the pane's right
    const available = 852 - CHROME
    expect(box.y).toBe(48 + CHROME + Math.floor((available - 291) / 2))
  })
  it('never lets the border inset widen a zero-width pane', () => {
    const box = webviewBox(0, 48, 852, CHROME)
    expect(box.width).toBe(0)
    expect(box.height).toBe(0)
  })
  it('hugs the chrome instead of overflowing on a short window', () => {
    const box = webviewBox(520, 48, 200, CHROME)
    expect(box.y).toBe(48 + CHROME)
    expect(box.height).toBeLessThanOrEqual(200 - CHROME)
  })
  it('stays inside the pane (width never negative)', () => {
    const box = webviewBox(0, 48, 852, CHROME)
    expect(box.width).toBe(0)
    expect(box.height).toBe(0)
  })
})

describe('proportional page zoom', () => {
  it('scales from the 1280 design width, capped at 1, floored at 0.2', () => {
    expect(zoomForWidth(640)).toBe(0.5)
    expect(zoomForWidth(1280)).toBe(1)
    expect(zoomForWidth(1600)).toBe(1) // never zoom in beyond 100%
    expect(zoomForWidth(100)).toBe(0.2)
  })
})

describe('viewport presets + display zoom (2026-11-28 窗口大小与缩放)', () => {
  it('the default viewport IS the legacy geometry: 720/1280 = 16:9 and the desktop preset', () => {
    expect(PANE_DEFAULT_VIEWPORT).toEqual({ w: 1280, h: 720 })
    expect(PANE_DEVICE_PRESETS[0]).toEqual({ type: 'desktop', w: 1280, h: 720 })
    expect(webviewAspect(PANE_DEFAULT_VIEWPORT.w, PANE_DEFAULT_VIEWPORT.h)).toBeCloseTo(9 / 16, 12)
    // 自适应 zoom against the default viewport == the legacy zoomForWidth value.
    expect(paneZoomFor(380, PANE_DEFAULT_VIEWPORT.w, null)).toBe(zoomForWidth(380))
    expect(paneZoomFor(380, PANE_DEFAULT_VIEWPORT.w, undefined)).toBe(zoomForWidth(380))
  })

  it('auto-fit swaps the denominator for the chosen viewport width (smaller viewport = bigger text)', () => {
    expect(paneZoomFor(380, 390, null)).toBeCloseTo(380 / 390, 12)
    expect(paneZoomFor(760, 1920, null)).toBeCloseTo(760 / 1920, 12)
    expect(paneZoomFor(2000, 1280, null)).toBe(1) // still never zooms past 1
    expect(paneZoomFor(380, 1920, null)).toBe(0.2) // 380/1920 < 0.2 — the legibility floor bites
    expect(paneZoomFor(100, 390, null)).toBeCloseTo(100 / 390, 12) // still above the floor
    expect(paneZoomFor(60, 1280, null)).toBe(0.2) // far below it
    expect(paneZoomFor(100, 100, null)).toBe(1) // floor only bites when the fit is below it
  })

  it('a fixed档 is absolute (1 = the page lays out at the pane width, Chrome Ctrl-0 semantics)', () => {
    expect(paneZoomFor(380, 1280, 1)).toBe(1)
    expect(paneZoomFor(380, 1280, 1.5)).toBe(1.5)
    expect(paneZoomFor(380, 390, 0.5)).toBe(0.5) // below the fit — user asked for it
    for (const z of PANE_ZOOM_PRESETS) expect(paneZoomFor(380, 1280, z)).toBe(z)
  })

  it('clamps garbage overrides and falls back to fit on null/absent', () => {
    expect(paneZoomFor(380, 1280, 9)).toBe(3)
    expect(paneZoomFor(380, 1280, 0.01)).toBe(0.25)
    expect(paneZoomFor(380, 1280, Number.NaN)).toBe(zoomForWidth(380))
    expect(paneZoomFor(380, 1280, null)).toBe(zoomForWidth(380))
  })

  it('webviewAspect guards bad input back to 16:9 and clamps portrait extremes', () => {
    expect(webviewAspect(0, 844)).toBe(9 / 16)
    expect(webviewAspect(Number.NaN, 720)).toBe(9 / 16)
    expect(webviewAspect(390, 844)).toBeCloseTo(844 / 390, 12)
    expect(webviewAspect(1920, 1080)).toBeCloseTo(1080 / 1920, 12)
    expect(webviewAspect(1280, 10000)).toBe(4) // aspect clamp
    expect(webviewAspect(1280, 10)).toBe(0.2)
  })

  it('the box follows the viewport aspect; portrait viewports hug the chrome when clamped', () => {
    // 1920×1080 keeps 16:9 — same box as legacy.
    expect(webviewBox(520, 48, 852, CHROME, webviewAspect(1920, 1080))).toEqual(webviewBox(520, 48, 852, CHROME))
    // A taller aspect derives a taller box (517 × 1024/768).
    const wide = webviewBox(520, 48, 2000, CHROME, webviewAspect(1024, 768))
    expect(wide.height).toBe(Math.round(517 * (768 / 1024)))
    // Portrait 390×844 wants ~1117px of height; a short window clamps it to
    // the available space and the box hugs the chrome instead of overflowing.
    const portrait = webviewBox(520, 48, 400, CHROME, webviewAspect(390, 844))
    expect(portrait.height).toBe(400 - CHROME)
    expect(portrait.y).toBe(48 + CHROME)
  })
})

describe('paneDisplayGeometry：自适应 = 虚拟视口整块装配（2026-12-01）', () => {
  it('手机 390×844 + 自适应：上下撑满、左右留白并居中，zoom 与框同一 scale', () => {
    // 侧栏典型几何：面板 380、可用高 = 792 − chrome(100) = 692。
    const g = paneDisplayGeometry(380, 56, 792, CHROME, 390, 844, null)
    const contentWidth = 380 - PANE_BORDER_WIDTH * 3
    const available = 792 - CHROME
    expect(g.box.height).toBe(available) // 上下撑满
    expect(g.box.width).toBeLessThan(contentWidth) // 左右留白
    // 框与 zoom 同一 scale：页面按 390×844 布局后整屏装进框。
    expect(g.zoom).toBeCloseTo(available / 844, 6)
    expect(g.box.width).toBe(Math.round(390 * g.zoom))
    expect(g.box.height).toBe(Math.round(844 * g.zoom))
    // 横向居中：两侧留白差 ≤ 1px（左缘仍保留 divider 的 2px 内缩）。
    const leftGap = g.box.x - PANE_BORDER_WIDTH * 2
    const rightGap = contentWidth - leftGap - g.box.width
    expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1)
    expect(g.box.y).toBe(56 + CHROME)
  })

  it('桌面 1280×720 + 自适应：宽度约束，旧 16:9 几何逐字节不变', () => {
    const legacy = webviewBox(380, 56, 792, CHROME, webviewAspect(1280, 720))
    const g = paneDisplayGeometry(380, 56, 792, CHROME, 1280, 720, null)
    expect(g.box).toEqual(legacy)
    expect(g.zoom).toBeCloseTo((380 - PANE_BORDER_WIDTH * 3) / 1280, 12)
  })

  it('宽扁可用区（浏览器主视图）：横版改为高度 fit，不再纵向裁切', () => {
    const g = paneDisplayGeometry(1300, 56, 764, 68, 1280, 720, null)
    const contentWidth = 1300 - PANE_BORDER_WIDTH * 3
    const available = 764 - 68
    expect(g.box.height).toBe(available)
    expect(g.box.width).toBeLessThan(contentWidth)
    expect(g.zoom).toBeCloseTo(available / 720, 6)
    expect(g.box.width).toBe(Math.round(1280 * g.zoom))
    expect(g.box.height).toBe(Math.round(720 * g.zoom))
  })

  it('固定档保持绝对 zoom + 面板宽撑满（横向溢出 = 真实浏览器裁切）', () => {
    const g = paneDisplayGeometry(380, 56, 792, CHROME, 390, 844, 1)
    expect(g.zoom).toBe(1)
    expect(g.box.width).toBe(380 - PANE_BORDER_WIDTH * 3)
    expect(g.box.x).toBe(PANE_BORDER_WIDTH * 2)
    expect(g.box.y).toBe(56 + CHROME)
  })

  it('非法视口回落默认 1280×720（最后一道兜底）', () => {
    const bad = paneDisplayGeometry(380, 56, 792, CHROME, Number.NaN, 0, null)
    const def = paneDisplayGeometry(380, 56, 792, CHROME, 1280, 720, null)
    expect(bad.box).toEqual(def.box)
    expect(bad.zoom).toBe(def.zoom)
  })
})

describe('device presets + bottom toolbar (2026-11-28 二刀，参考 ZCode)', () => {
  it('终端类型映射到命名视口；桌面 = 默认档（旧几何），幻灯片 = 全高清', () => {
    expect(PANE_DEVICE_PRESETS.map((p) => p.type)).toEqual(['desktop', 'phone', 'tablet', 'slide'])
    expect(paneDeviceOf(1280, 720)).toBe('desktop')
    expect(paneDeviceOf(390, 844)).toBe('phone')
    expect(paneDeviceOf(768, 1024)).toBe('tablet')
    expect(paneDeviceOf(1920, 1080)).toBe('slide')
    // 非设备档（手输尺寸）= custom——自定义由宽×高输入框承载，无预设行。
    expect(paneDeviceOf(1024, 768)).toBe('custom')
    expect(paneDeviceOf(1234, 567)).toBe('custom')
  })

  it('自定义视口区间是共享单一事实源（输入框校验与主进程 validViewportDim 同源）', () => {
    expect(PANE_VIEWPORT_MIN).toBe(240)
    expect(PANE_VIEWPORT_MAX).toBe(7680)
  })

  it('工具条固定高度 = 32px 控件行 + 1px border-top（DOM 工具条）', () => {
    expect(PANE_TOOLBAR_HEIGHT).toBe(33)
  })
})

describe('webviewSlotGeometry — DOM slot budget（波次 2 WebviewTabHost 用）', () => {
  it('returns a box relative to the DOM slot, never wider than the slot', () => {
    const g = webviewSlotGeometry(800, 450, 1280, 720, null)
    expect(g.zoom).toBeCloseTo(Math.min(800 / 1280, 450 / 720), 12)
    expect(g.box.width).toBeLessThanOrEqual(800)
    expect(g.box.height).toBeLessThanOrEqual(450)
    expect(g.box.x).toBeGreaterThanOrEqual(0)
    expect(g.box.y).toBeGreaterThanOrEqual(0)
  })

  it('portrait viewport fills the slot height and centers horizontally', () => {
    const g = webviewSlotGeometry(380, 692, 390, 844, null)
    expect(g.box.height).toBeLessThanOrEqual(692)
    expect(g.box.width).toBeLessThan(380)
    expect(g.zoom).toBeCloseTo(692 / 844, 6)
  })
})

describe('address-bar normalization', () => {
  it('completes bare hosts with https:// (mail.163.com case)', () => {
    expect(normalizeAddressBarInput('mail.163.com')).toBe('https://mail.163.com')
    expect(normalizeAddressBarInput('localhost:5173')).toBe('https://localhost:5173')
    expect(normalizeAddressBarInput('  example.com/path?q=1  ')).toBe('https://example.com/path?q=1')
  })
  it('passes through schemed urls untouched', () => {
    expect(normalizeAddressBarInput('http://a.com/')).toBe('http://a.com/')
    expect(normalizeAddressBarInput('HTTPS://A.COM/x')).toBe('HTTPS://A.COM/x')
    expect(normalizeAddressBarInput('about:blank')).toBe('about:blank')
  })
})

describe('default zoom is adaptive (2026-12-20)', () => {
  it('PANE_DEFAULT_ZOOM is null (自适应), never a fixed percentage', () => {
    expect(PANE_DEFAULT_ZOOM).toBeNull()
    expect(PANE_ZOOM_PRESETS).not.toContain(PANE_DEFAULT_ZOOM)
  })
  it('default geometry uses fit scale, not 1:1', () => {
    const g = webviewSlotGeometry(543, 305, PANE_DEFAULT_VIEWPORT.w, PANE_DEFAULT_VIEWPORT.h, PANE_DEFAULT_ZOOM)
    expect(g.zoom).toBeLessThan(0.5)
    expect(g.zoom).toBeCloseTo(Math.min(543 / PANE_DEFAULT_VIEWPORT.w, 305 / PANE_DEFAULT_VIEWPORT.h), 6)
  })
})

