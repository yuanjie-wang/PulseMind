/**
 * 浏览器窗格 per-window 注册表（PLAN-popout-browser-pane，2026-10-31）：
 * dock 从主窗单例改为按窗口注册表，BrowserService 的 pane 状态/push/freshness
 * 全部按 windowId 键控——弹窗承载自己的浏览器窗格，两窗各看各的 scope 零争用
 * （watch 守卫链保证一个会话只活在一个窗口）。
 *
 * 驱动真 BrowserService + 真 dock 注册表：electron stub 的
 * fromWebContents 恒 null，窗口解析经 resolveWindow seam 覆写映射到 fake
 * window（id/on/getContentSize/contentView），fake sender 记录收到的推送。
 * app-view backend 刻意不建（无 CDP）：viewOfTab 回 null、url/title 空，
 * scope 内的 tab 由台账直种——正好隔离出「per-window 路由」这一层。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents, WebContentsView } from 'electron'
import { PANE_BORDER_WIDTH, PANE_CHROME_HEIGHT, PANE_TOOLBAR_HEIGHT } from '../src/shared/browser/pane'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-pane-windows-'))

const { BrowserService } = await import('../src/main/browser/BrowserService')
const { appViewDock } = await import('../src/main/browser/app-view-dock')
// Runtime signal carried on every ServiceTab since page-watch.ts (dialogs +
// fault ring); the hand-seeded entries below must carry it too.
const { PageNotes } = await import('../src/main/browser/page-watch')

type FakeWin = BrowserWindow & { destroyed: boolean; destroy(): void }

const sent: Array<{ sender: WebContents; payload: Record<string, unknown> }> = []

const makeWindow = (id: number): FakeWin => {
  const added: unknown[] = []
  const removed: unknown[] = []
  const win = {
    id,
    destroyed: false,
    isDestroyed() { return this.destroyed },
    on() { return win },
    getContentSize() { return [1280, 800] },
    contentView: {
      addChildView: (v: unknown) => { added.push(v) },
      removeChildView: (v: unknown) => { removed.push(v) },
    },
    __added: added,
    __removed: removed,
    destroy() { this.destroyed = true },
  }
  return win as unknown as FakeWin
}

const makeSender = () => {
  const sender = {
    destroyed: false,
    isDestroyed() { return this.destroyed },
    send(_channel: string, payload: Record<string, unknown>) { sent.push({ sender: sender as unknown as WebContents, payload }) },
  }
  return sender as unknown as WebContents & { __id: symbol }
}

const svc = new BrowserService()
const winBySender = new Map<WebContents, FakeWin>()
;(svc as unknown as { resolveWindow: (s: WebContents) => FakeWin | null }).resolveWindow = (s) => winBySender.get(s) ?? null

const stateOf = (convId: string, chatAreaWidth = 800) => ({ viewKind: 'chat', conversationId: convId, chatAreaWidth, browserActive: true, chromeOverlayHeight: 0 })

const seedTab = (id: string, scopeId: string) => {
  ;(svc as unknown as { tabs: Map<string, unknown> }).tabs.set(id, {
    id, backendId: 'app-view', scopeId, origin: 'user', createdAt: '2026-10-31T00:00:00.000Z',
    tab: { close: async () => {} },
  })
}

const reset = () => {
  sent.length = 0
  winBySender.clear()
  for (const key of ['paneWindows', 'lastPanePush', 'lastShownFresh', 'lastPaneVisible', 'tabs', 'paneActiveTab'] as const) {
    ;(svc as unknown as Record<string, Map<unknown, unknown>>)[key] = new Map()
  }
  ;(svc as unknown as { paneWidth: number | null }).paneWidth = null
  // 窗口大小与缩放（2026-11-28）：display 全局设置一并归零（默认 1280×720 / 自适应）。
  const display = svc as unknown as { paneViewportW: number; paneViewportH: number; paneZoom: number | null }
  display.paneViewportW = 1280
  display.paneViewportH = 720
  display.paneZoom = null
  ;(appViewDock as unknown as { docks: Map<number, unknown> }).docks.clear()
}

const sendsTo = (sender: WebContents) => sent.filter((s) => s.sender === sender).map((s) => s.payload)

beforeEach(reset)

describe('per-window pane registry', () => {
  it('two windows, two scopes: each sender receives ONLY its own scoped snapshot', () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const senderA = makeSender(); const senderB = makeSender()
    winBySender.set(senderA, winA); winBySender.set(senderB, winB)
    seedTab('t1', 'conv_a')

    svc.handlePaneState(stateOf('conv_a'), senderA)
    svc.handlePaneState(stateOf('conv_b'), senderB)

    const a = sendsTo(senderA)
    const b = sendsTo(senderB)
    expect(a.length).toBeGreaterThan(0)
    expect(b.length).toBeGreaterThan(0)
    const lastA = a[a.length - 1]
    const lastB = b[b.length - 1]
    // Window A shows conv_a WITH its tab; window B shows conv_b (none).
    expect(lastA.conversationId).toBe('conv_a')
    expect(lastA.visible).toBe(true)
    expect(lastA.tabs).toEqual([{ id: 't1', url: '', title: '', active: true }])
    expect(lastB.conversationId).toBe('conv_b')
    expect(lastB.visible).toBe(false)
    expect(lastB.tabs).toEqual([])
    // No cross-talk: A never learns B's scope, nor the reverse.
    expect(a.every((p) => p.conversationId === 'conv_a')).toBe(true)
    expect(b.every((p) => p.conversationId === 'conv_b')).toBe(true)
  })

  it('a renderer reload (same window, new sender) re-pushes identical content', () => {
    const winA = makeWindow(1)
    const senderA1 = makeSender(); const senderA2 = makeSender()
    winBySender.set(senderA1, winA); winBySender.set(senderA2, winA)
    seedTab('t1', 'conv_a')
    svc.handlePaneState(stateOf('conv_a'), senderA1)
    const before = sendsTo(senderA2).length
    // Same window id, fresh WebContents: the equality gate must not swallow
    // the re-push (review 2026-09-18 M1, now per window).
    svc.handlePaneState(stateOf('conv_a'), senderA2)
    expect(sendsTo(senderA2).length).toBeGreaterThan(before)
  })

  it('pane actions route to the SENDER window’s scope (no cross-window reach)', async () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const senderA = makeSender(); const senderB = makeSender()
    winBySender.set(senderA, winA); winBySender.set(senderB, winB)
    seedTab('t1', 'conv_a')
    seedTab('t2', 'conv_a')
    svc.handlePaneState(stateOf('conv_a'), senderA)
    svc.handlePaneState(stateOf('conv_b'), senderB)
    sent.length = 0

    // B tries to select A's tab — the scope guard must drop it.
    await svc.handlePaneAction({ op: 'selectTab', tabId: 't1' } as never, senderB)
    // A selects its own OLDER tab (active falls back to the newest, t2 — so
    // this selection actually changes something and must push).
    await svc.handlePaneAction({ op: 'selectTab', tabId: 't1' } as never, senderA)

    const a = sendsTo(senderA)
    expect(a.length).toBeGreaterThan(0)
    const lastTabs = a[a.length - 1].tabs as Array<{ id: string; active: boolean }>
    expect(lastTabs.find((t) => t.id === 't1')?.active).toBe(true)
    expect(lastTabs.find((t) => t.id === 't2')?.active).toBe(false)
    // B's snapshot never shows A's tabs as its own.
    for (const p of sendsTo(senderB)) {
      for (const t of (p.tabs as Array<Record<string, unknown>>) ?? []) expect(t.id).not.toBe('t1')
    }
  })

  it('width drag clamps against the SENDER window’s chat area, applies to every dock', async () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const senderA = makeSender(); const senderB = makeSender()
    winBySender.set(senderA, winA); winBySender.set(senderB, winB)
    svc.handlePaneState(stateOf('conv_a', 800), senderA)
    svc.handlePaneState(stateOf('conv_b', 1300), senderB)
    sent.length = 0

    await svc.handlePaneWidth(5000, senderA) // absurd — clamps to 60% of 800 = 480

    for (const p of sendsTo(senderA)) expect(p.width).toBe(480)
    for (const p of sendsTo(senderB)) expect(p.width).toBe(480)
    const dockA = appViewDock.dockFor(winA) as unknown as { width: number }
    const dockB = appViewDock.dockFor(winB) as unknown as { width: number }
    expect(dockA.width).toBe(480)
    expect(dockB.width).toBe(480)
  })

  it('a destroyed window is pruned (no entry, no further pushes)', async () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const senderA = makeSender(); const senderB = makeSender()
    winBySender.set(senderA, winA); winBySender.set(senderB, winB)
    seedTab('t1', 'conv_a')
    svc.handlePaneState(stateOf('conv_a'), senderA)
    svc.handlePaneState(stateOf('conv_b'), senderB)
    expect(sendsTo(senderA).length).toBeGreaterThan(0)
    sent.length = 0

    winA.destroyed = true
    senderA.destroyed = true
    // Any service tick prunes — B's push runs the sweep.
    svc.handlePaneState(stateOf('conv_b'), senderB)

    expect((svc as unknown as { paneWindows: Map<number, unknown> }).paneWindows.has(1)).toBe(false)
    expect(sendsTo(senderA).length).toBe(0)
  })
})

describe('dock registry: re-parenting + holder-routed detach/zoom', () => {
  it('show() steals the view from the previous dock (re-parenting)', () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const view = { setBounds: () => {}, webContents: { setZoomFactor: () => {} } } as unknown as WebContentsView
    appViewDock.show(winA, view)
    expect((winA as unknown as { __added: unknown[] }).__added).toContain(view)
    appViewDock.show(winB, view)
    // Removed from A, mounted in B — a view has exactly one parent.
    expect((winA as unknown as { __removed: unknown[] }).__removed).toContain(view)
    expect((winB as unknown as { __added: unknown[] }).__added).toContain(view)
  })

  it('detach and restampZoom route to the dock HOLDING the view', () => {
    const winA = makeWindow(1)
    const zoom = { calls: 0 }
    const view = { setBounds: () => {}, webContents: { setZoomFactor: () => { zoom.calls++ } } } as unknown as WebContentsView
    appViewDock.show(winA, view)
    // Visible is still false here — the show folded the view (0×0, no stamp).
    expect(zoom.calls).toBe(0)
    appViewDock.setVisible(winA, true)
    // The layout lift stamps the zoom once (the holding dock's own width).
    expect(zoom.calls).toBe(1)
    appViewDock.restampZoom(view)
    expect(zoom.calls).toBe(2)
    appViewDock.detach(view)
    // After detach nothing holds the view — no further stamp.
    appViewDock.restampZoom(view)
    expect(zoom.calls).toBe(2)
    expect((winA as unknown as { __removed: unknown[] }).__removed).toContain(view)
  })
})

// ── 沉浸窗口 pane 契约（2026-10-31 三面板：insets + paneWidth 直通）──
describe('immersive pane contract: insets + paneWidth 直通', () => {
  it('paneWidth 绕开 chatArea clamp；insets 到 dock；缺省 = 全 0（主窗/popout 旧几何不变）', () => {
    const win = makeWindow(31)
    const sender = makeSender()
    winBySender.set(sender, win)
    seedTab('t1', 'conv_a')
    svc.handlePaneState(
      { ...stateOf('conv_a'), paneWidth: 666, topInset: 38, rightInset: 5, bottomInset: 6 } as never,
      sender,
    )
    const dock = (appViewDock as unknown as { docks: Map<number, { width: number; topInset: number; rightInset: number; bottomInset: number }> })
      .docks.get(31)!
    // 直通：不是 clampPaneWidth(…, chatAreaWidth 800) 的旧数学。
    expect(dock.width).toBe(666)
    expect(dock.topInset).toBe(38)
    expect(dock.rightInset).toBe(5)
    expect(dock.bottomInset).toBe(6)
  })

  it('不带 inset/paneWidth 的推送（主窗/popout）：insets 全 0、宽度走旧 clamp', () => {
    const win = makeWindow(32)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('conv_a'), sender)
    const dock = (appViewDock as unknown as { docks: Map<number, { width: number; topInset: number; rightInset: number; bottomInset: number }> })
      .docks.get(32)!
    expect(dock.topInset).toBe(0)
    expect(dock.rightInset).toBe(0)
    expect(dock.bottomInset).toBe(0)
    expect(dock.width).toBe((svc as unknown as { resolvePaneWidthFor: (w: number) => number }).resolvePaneWidthFor(800))
  })

  it('dock layout() 把原生 view 收进卡片内容盒：paneTop += topInset、右缘收 rightInset、高度扣 bottomInset', () => {
    const win = makeWindow(33)
    const dock = appViewDock.dockFor(win as unknown as BrowserWindow)
    const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
    const view = {
      setBounds: (b: { x: number; y: number; width: number; height: number }) => { boxes.push({ ...b }) },
      webContents: { setZoomFactor: () => {} },
    } as unknown as WebContentsView
    const d = dock as unknown as {
      attached: unknown
      mounted: Set<unknown>
      visible: boolean
      width: number
      setInsets: (t: number, r: number, b: number) => void
    }
    d.attached = view
    d.mounted = new Set([view])
    d.visible = true
    d.width = 500
    d.setInsets(38, 5, 6)
    const box = boxes[boxes.length - 1]
    // 内容 1280×800：paneTop = TITLE_BAR(56)+38；paneHeight = 800−94−6。
    // view 宽 = 500−3（webviewBox 自身的 divider 内缩），右缘 = 1280−5−1。
    expect(box.width).toBe(497)
    expect(box.x).toBe(1280 - 500 - 5 + 2)
    const height = Math.floor((497 * 9) / 16)
    const available = 800 - (56 + 38) - 6 - 100
    expect(box.y).toBe(56 + 38 + 100 + Math.floor((available - height) / 2))
    // 归零回落旧几何：pane 贴窗右缘、从 TITLE_BAR_HEIGHT 起。
    d.setInsets(0, 0, 0)
    const base = boxes[boxes.length - 1]
    expect(base.x).toBe(1280 - 500 + 2)
    expect(base.y).toBe(56 + 100 + Math.floor((800 - 56 - 100 - height) / 2))
  })
})

// ── 窗口大小与缩放（2026-11-28）：虚拟视口 + 缩放档的全局显示设置 ──────
// chip 一击 = 一个字段；service 合并持久化 → 所有 dock setDisplay → 回显三
// 字段（paneUpdateEquals 必须认识它们，否则仅 display 变化的 push 被吞）。
describe('窗口大小与缩放（pane display）', () => {
  it('handlePaneDisplay 合并持久化、落每个 dock 并回显三字段', async () => {
    const winA = makeWindow(41)
    const winB = makeWindow(42)
    const senderA = makeSender()
    const senderB = makeSender()
    winBySender.set(senderA, winA)
    winBySender.set(senderB, winB)
    svc.handlePaneState(stateOf('conv_a'), senderA)
    svc.handlePaneState(stateOf('conv_b'), senderB)
    sent.length = 0

    await svc.handlePaneDisplay({ viewportW: 390, viewportH: 844, zoom: 1.25 })

    for (const win of [winA, winB]) {
      const dock = appViewDock.dockFor(win) as unknown as { viewportW: number; viewportH: number; zoomOverride: number | null }
      expect(dock.viewportW).toBe(390)
      expect(dock.viewportH).toBe(844)
      expect(dock.zoomOverride).toBe(1.25)
    }
    // 回显到达每个 sender，且三字段齐全（chrome popover 的选中态靠它）。
    for (const sender of [senderA, senderB]) {
      const pushes = sendsTo(sender)
      expect(pushes.length).toBeGreaterThan(0)
      const last = pushes[pushes.length - 1]
      expect(last.viewportW).toBe(390)
      expect(last.viewportH).toBe(844)
      expect(last.zoom).toBe(1.25)
    }
    // 持久化到 settings.browser（paneWidth 同款）。
    const { settingsStore } = await import('../src/main/storage/settings-store')
    const settings = await settingsStore.get()
    expect(settings.browser?.paneViewportW).toBe(390)
    expect(settings.browser?.paneViewportH).toBe(844)
    expect(settings.browser?.paneZoom).toBe(1.25)
  })

  it('缺席字段保持当前、zoom null 显式回自适应、垃圾输入被钳', async () => {
    const win = makeWindow(43)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('conv_a'), sender)
    sent.length = 0

    await svc.handlePaneDisplay({ viewportW: 768, viewportH: 1024, zoom: 1.25 })
    await svc.handlePaneDisplay({ zoom: null }) // 只动 zoom；视口保持
    const d = svc as unknown as { paneViewportW: number; paneViewportH: number; paneZoom: number | null }
    expect(d.paneZoom).toBe(null)
    expect(d.paneViewportW).toBe(768)
    expect(d.paneViewportH).toBe(1024)
    await svc.handlePaneDisplay({ viewportW: 10 }) // 非法维 → 回落当前
    expect(d.paneViewportW).toBe(768)
    await svc.handlePaneDisplay({ zoom: 9 }) // 档外绝对值 → clamp 到 paneZoomFor 的上限
    expect(d.paneZoom).toBe(3)
    await svc.handlePaneDisplay({ viewportW: 1440, viewportH: 900, zoom: undefined }) // 缺席 = 原地不动
    expect(d.paneViewportW).toBe(1440)
    expect(d.paneZoom).toBe(3)
  })

  it('新窗口首挂即拿到全局 display（syncPaneFor 随 pane 推送盖章）', async () => {
    await svc.handlePaneDisplay({ viewportW: 768, viewportH: 1024, zoom: 0.75 })
    const win = makeWindow(44)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('conv_a'), sender)
    const dock = appViewDock.dockFor(win) as unknown as { viewportW: number; viewportH: number; zoomOverride: number | null }
    expect(dock.viewportW).toBe(768)
    expect(dock.viewportH).toBe(1024)
    expect(dock.zoomOverride).toBe(0.75)
  })

  it('display 回显不被 paneUpdateEquals 吞掉（仅三字段变化也推送）', async () => {
    const win = makeWindow(45)
    const sender = makeSender()
    winBySender.set(sender, win)
    seedTab('t1', 'conv_a')
    svc.handlePaneState(stateOf('conv_a'), sender)
    sent.length = 0
    await svc.handlePaneDisplay({ zoom: 1.5 })
    const pushes = sendsTo(sender)
    expect(pushes.length).toBeGreaterThan(0)
    expect(pushes[pushes.length - 1].zoom).toBe(1.5)
  })

  it('dock layout() 按视口比例落 bounds、按 paneDisplayGeometry 盖 zoom（默认 1280×720 = 旧几何）', () => {
    const win = makeWindow(46)
    const dock = appViewDock.dockFor(win)
    const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
    const zooms: number[] = []
    const view = {
      setBounds: (b: { x: number; y: number; width: number; height: number }) => { boxes.push({ ...b }) },
      webContents: { setZoomFactor: (z: number) => { zooms.push(z) } },
    } as unknown as WebContentsView
    const d = dock as unknown as {
      attached: unknown
      mounted: Set<unknown>
      visible: boolean
      width: number
      setDisplay: (w: number, h: number, z: number | null) => void
    }
    d.attached = view
    d.mounted = new Set([view])
    d.visible = true
    d.width = 500
    // 1024×768 视口：显示框变 4:3（不是旧 16:9），自适应 zoom 分母是**显示框
    // 自身宽度**（面板宽 − 3），页面布局宽才恰为 1024。
    d.setDisplay(1024, 768, null)
    const wide = boxes[boxes.length - 1]
    expect(wide.width).toBe(497)
    expect(wide.height).toBe(Math.round(497 * (768 / 1024)))
    expect(zooms[zooms.length - 1]).toBeCloseTo(497 / 1024, 12)
    // 固定档为绝对 zoom（100% = 页面按面板宽 1:1）。
    d.setDisplay(1024, 768, 1.25)
    expect(zooms[zooms.length - 1]).toBe(1.25)
    // 默认视口 1280×720 回旧几何：720/1280 恰为 16:9，框与旧 webviewBox 一致。
    d.setDisplay(1280, 720, null)
    const base = boxes[boxes.length - 1]
    expect(base.height).toBe(Math.round((497 * 9) / 16))
    expect(zooms[zooms.length - 1]).toBeCloseTo(497 / 1280, 12)
  })

  it('dock layout() 手机 390×844 + 自适应：上下撑满可用区、左右留白并居中（2026-12-01）', () => {
    const win = makeWindow(47)
    const dock = appViewDock.dockFor(win)
    const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
    const zooms: number[] = []
    const view = {
      setBounds: (b: { x: number; y: number; width: number; height: number }) => { boxes.push({ ...b }) },
      webContents: { setZoomFactor: (z: number) => { zooms.push(z) } },
    } as unknown as WebContentsView
    const d = dock as unknown as {
      attached: unknown
      mounted: Set<unknown>
      visible: boolean
      width: number
      setDisplay: (w: number, h: number, z: number | null) => void
    }
    d.attached = view
    d.mounted = new Set([view])
    d.visible = true
    d.width = 500
    d.setDisplay(390, 844, null)
    const box = boxes[boxes.length - 1]
    const zoom = zooms[zooms.length - 1]
    // 可用高 = 800 − TITLE_BAR(56) − chrome(100)；手机竖版由高度约束。
    const available = 800 - 56 - PANE_CHROME_HEIGHT
    expect(box.height).toBe(available)
    expect(box.width).toBeLessThan(497)
    expect(box.width).toBe(Math.round(390 * zoom))
    expect(zoom).toBeCloseTo(available / 844, 6)
    // 横向居中：两侧留白差 ≤ 1px（右锚 = 1280 − 面板宽）。
    const leftGap = box.x - (1280 - 500) - PANE_BORDER_WIDTH * 2
    const rightGap = 497 - leftGap - box.width
    expect(Math.abs(leftGap - rightGap)).toBeLessThanOrEqual(1)
  })

  it('临时浮层只裁剪不让页面缩放：工具条菜单 / 地址栏下拉不改变 page zoom（2026-12-01）', () => {
    const win = makeWindow(48)
    const dock = appViewDock.dockFor(win)
    const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
    const zooms: number[] = []
    const view = {
      setBounds: (b: { x: number; y: number; width: number; height: number }) => { boxes.push({ ...b }) },
      webContents: { setZoomFactor: (z: number) => { zooms.push(z) } },
    } as unknown as WebContentsView
    const d = dock as unknown as {
      attached: unknown
      mounted: Set<unknown>
      visible: boolean
      width: number
      setDisplay: (w: number, h: number, z: number | null) => void
      setBottomReserve: (px: number) => void
      setChromeOverlay: (px: number) => void
    }
    d.attached = view
    d.mounted = new Set([view])
    d.visible = true
    d.width = 500
    d.setDisplay(390, 844, null)
    // 稳定态：工具条常量已预留，手机视口由高度约束。
    d.setBottomReserve(PANE_TOOLBAR_HEIGHT)
    const stableZoom = zooms[zooms.length - 1]
    const stableBox = boxes[boxes.length - 1]
    expect(stableBox.height).toBe(800 - 56 - PANE_CHROME_HEIGHT - PANE_TOOLBAR_HEIGHT)
    // 工具条菜单向上打开：只从底部裁剪，zoom 与框宽/居中都不动。
    d.setBottomReserve(PANE_TOOLBAR_HEIGHT + 120)
    expect(zooms[zooms.length - 1]).toBe(stableZoom)
    expect(boxes[boxes.length - 1].height).toBe(stableBox.height - 120)
    expect(boxes[boxes.length - 1].width).toBe(stableBox.width)
    // 地址栏下拉：view 下推、底部裁剪，zoom 仍不动。
    d.setBottomReserve(PANE_TOOLBAR_HEIGHT)
    d.setChromeOverlay(150)
    expect(zooms[zooms.length - 1]).toBe(stableZoom)
    expect(boxes[boxes.length - 1].y).toBe(56 + PANE_CHROME_HEIGHT + 150)
    expect(boxes[boxes.length - 1].height).toBe(stableBox.height - 150)
    expect(boxes[boxes.length - 1].width).toBe(stableBox.width)
  })

  it('IPC 四件套接线：channel / preload / bridge / handler 同源', async () => {
    const { readFileSync } = await import('node:fs')
    const channels = readFileSync('src/shared/ipc-channels.ts', 'utf8')
    expect(channels).toContain("BROWSER_PANE_DISPLAY: 'browser:pane-display'")
    const preload = readFileSync('src/preload/index.ts', 'utf8')
    expect(preload).toContain('browserPaneSetDisplay: (display: PaneDisplayInput) => ipcRenderer.invoke(IPC_CHANNELS.BROWSER_PANE_DISPLAY, display)')
    const bridge = readFileSync('src/shared/types/electron-bridge.ts', 'utf8')
    expect(bridge).toContain('browserPaneSetDisplay: (display: PaneDisplayInput) => Promise<void>')
    const handler = readFileSync('src/main/ipc/browser.handler.ts', 'utf8')
    expect(handler).toContain('IPC_CHANNELS.BROWSER_PANE_DISPLAY')
    expect(handler).toContain('browserService.handlePaneDisplay(display)')
  })

  it('底部工具条实测高度随 pane 状态推送 → dock 底部预留（box 中心随预留上移）', () => {
    const win = makeWindow(47)
    const dock = appViewDock.dockFor(win)
    const boxes: Array<{ x: number; y: number; width: number; height: number }> = []
    const view = {
      setBounds: (b: { x: number; y: number; width: number; height: number }) => { boxes.push({ ...b }) },
      webContents: { setZoomFactor: () => {} },
    } as unknown as WebContentsView
    const d = dock as unknown as {
      attached: unknown
      mounted: Set<unknown>
      visible: boolean
      width: number
      setBottomReserve: (px: number) => void
    }
    d.attached = view
    d.mounted = new Set([view])
    d.visible = true
    d.width = 500
    d.setBottomReserve(PANE_TOOLBAR_HEIGHT)
    // 内容 1280×800：paneHeight = 800−56−33；可用 = −100 chrome。497×280 的
    // 16:9 盒在其中垂直居中 → y = 56+100+floor((611−280)/2) = 321。
    let box = boxes[boxes.length - 1]
    expect(box.y).toBe(321)
    // 归零回落：可用区多出 33，中心随之下移（预留确实参与几何，不是装饰）。
    d.setBottomReserve(0)
    box = boxes[boxes.length - 1]
    expect(box.y).toBe(338)
  })

  it('handlePaneState 把 bottomToolbarHeight 路由到 dock；缺席 = 0（旧推送者几何不变）', () => {
    const win = makeWindow(48)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState({ ...stateOf('conv_a'), bottomToolbarHeight: 72 } as never, sender)
    const dock = appViewDock.dockFor(win) as unknown as { bottomReserve: number }
    expect(dock.bottomReserve).toBe(72)
    const win2 = makeWindow(49)
    const sender2 = makeSender()
    winBySender.set(sender2, win2)
    svc.handlePaneState(stateOf('conv_b'), sender2)
    const dock2 = appViewDock.dockFor(win2) as unknown as { bottomReserve: number }
    expect(dock2.bottomReserve).toBe(0)
  })

  it('chrome 底部工具条接线：单行常驻（设备下拉+宽高输入+缩放下拉），菜单走预留通道', async () => {
    const { readFileSync } = await import('node:fs')
    const chrome = readFileSync('src/renderer/src/components/browser/BrowserPaneChrome.tsx', 'utf8')
    // ZCode 同款形态：单行常驻工具条 + 三个控件 + 向上开的 body-portal 菜单。
    expect(chrome).toContain('data-pm-pane-toolbar')
    expect(chrome).toContain('height: PANE_TOOLBAR_HEIGHT')
    expect(chrome).toContain('data-pm-device-trigger')
    expect(chrome).toContain('data-pm-custom-w')
    expect(chrome).toContain('data-pm-custom-h')
    expect(chrome).toContain('data-pm-zoom-trigger')
    expect(chrome).toContain('data-pm-pane-toolbar-menu')
    // Wave 2：工具条菜单不再向 dock 报高度预留——webview 宿主在 DOM 层，菜单
    // 直接靠 z-index(1000) 覆盖；chrome 把内容槽矩形报给 WebviewTabHost。
    expect(chrome).toContain('data-pm-webview-slot')
    expect(chrome).toContain('setWebviewSlot')
    expect(chrome).not.toContain('setPaneToolbarMenuHeight')
    expect(chrome).toContain('paneDeviceOf')
    // 一刀 popover 形态 + 二刀过渡形态（chips/双行/步进器）的残留负扫。
    expect(chrome).not.toContain('data-pane-display-trigger')
    expect(chrome).not.toContain('data-pm-pane-display-menu')
    expect(chrome).not.toContain('displayMenuOpen')
    expect(chrome).not.toContain('MonitorSmartphone')
    expect(chrome).not.toContain('pm-pane-display-chip')
    expect(chrome).not.toContain('data-pm-zoom-step')
    expect(chrome).not.toContain('customRowOpen')
  })
})

// ── 后台标签页自动激活（2026-11-13 四轮实测的阻断级问题）──────────────
// dock 把非活跃视图压成 0×0（zero-size 不绘制），后台 tab 的 innerWidth 与
// 一切元素矩形归零——可见性检查必然超时。观察/交互命令必须先把标签页切到
// 窗格前台；窗格折叠（browserActive=false）时连活跃视图也是 0×0，视口依赖
// 命令快速失败并点名原因。

describe('后台标签页交互自动激活', () => {
  const mkPage = (viewportOn: boolean) => ({
    evaluate: async () => viewportOn,
    locator: () => ({ waitFor: async () => {} }),
    waitForURL: async () => {},
    waitForFunction: async () => {},
    waitForLoadState: async () => {},
    url: () => 'https://x.test/page',
    title: async () => '页面',
    goto: async () => {},
    // page-watch.ts attaches dialog/console/pageerror/requestfailed listeners
    // on first interest; the fake is inert but must accept them.
    on: () => {},
  })

  const seedRealTab = (id: string, scopeId: string, viewportOn: boolean) => {
    ;(svc as unknown as { tabs: Map<string, unknown> }).tabs.set(id, {
      id,
      backendId: 'app-view',
      scopeId,
      origin: 'user',
      createdAt: '2026-11-13T00:00:00.000Z',
      tab: { close: async () => {}, page: mkPage(viewportOn) },
      notes: new PageNotes(),
      faultCursor: 0,
    })
  }

  it('后台标签页的观察/交互命令先把它切到前台（paneActiveTab 翻转）', async () => {
    const winA = makeWindow(1)
    const senderA = makeSender()
    winBySender.set(senderA, winA)
    seedRealTab('t_fg', 'conv_a', true)
    seedRealTab('t_bg', 'conv_a', true)
    svc.handlePaneState(stateOf('conv_a'), senderA)
    // 活跃标签页缺省回落到最新的 t_bg；对 t_fg（后台）做一次观察命令。
    const activeTabOf = () => (svc as unknown as { paneActiveTab: Map<string, string> }).paneActiveTab.get('conv_a')
    expect(activeTabOf()).toBe('t_bg')

    const r = await svc.executeCommand({ method: 'waitFor', tabId: 't_fg', selector: '.x', timeoutMs: 1000 } as never, 'conv_a')
    expect(r.ok).toBe(true)
    expect(activeTabOf()).toBe('t_fg')
  })

  it('纯信息命令不抢前台（getState/evaluate），close 不需要活句柄', async () => {
    const winA = makeWindow(1)
    const senderA = makeSender()
    winBySender.set(senderA, winA)
    seedRealTab('t_fg', 'conv_a', true)
    seedRealTab('t_bg', 'conv_a', true)
    svc.handlePaneState(stateOf('conv_a'), senderA)
    const activeTabOf = () => (svc as unknown as { paneActiveTab: Map<string, string> }).paneActiveTab.get('conv_a')

    await svc.executeCommand({ method: 'getState', tabId: 't_fg' } as never, 'conv_a')
    expect(activeTabOf()).toBe('t_bg')
  })

  it('折叠窗格上视口依赖命令快速失败并点名 0×0，不靠 8s 可见性超时', async () => {
    const winA = makeWindow(1)
    const senderA = makeSender()
    winBySender.set(senderA, winA)
    seedRealTab('t1', 'conv_a', false) // 视口关着（窗格折叠的模拟）
    svc.handlePaneState({ ...stateOf('conv_a'), browserActive: false }, senderA)

    const err = await svc
      .executeCommand({ method: 'waitFor', tabId: 't1', selector: '.x', timeoutMs: 1000 } as never, 'conv_a')
      .then((r) => (r.ok ? null : r))
      .then((r) => (r ? (r as { error: { message: string } }).error.message : 'no-error'))
    expect(err).toContain('0×0')
    expect(err).toContain('折叠')
  })
})
