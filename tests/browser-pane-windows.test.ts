/**
 * 浏览器窗格 per-window 注册表（PLAN-popout-browser-pane，2026-10-31；wave 4
 * 拆 dock 税后仍按 windowId 键控）：弹窗承载自己的浏览器窗格，两窗各看各的
 * scope 零争用（watch 守卫链保证一个会话只活在一个窗口）。
 *
 * 驱动真 BrowserService：electron stub 的 fromWebContents 恒 null，窗口解析
 * 经 resolveWindow seam 覆写映射到 fake window（id/on/isDestroyed），fake
 * sender 记录收到的推送。app-view backend 刻意不建（无 CDP）：scope 内的 tab
 * 由台账直种——正好隔离出「per-window 路由 / 推送」这一层。原生 dock 已拆，
 * 布局与几何归 DOM（见 pane-layout 与 WebviewTabHost 测试）。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents } from 'electron'
import { PANE_DEFAULT_ZOOM, webviewSlotGeometry } from '../src/shared/browser/pane'

process.env.HOME = mkdtempSync(join(tmpdir(), 'pulsemind-pane-windows-'))

const { BrowserService } = await import('../src/main/browser/BrowserService')
// Runtime signal carried on every ServiceTab since page-watch.ts (dialogs +
// fault ring); the hand-seeded entries below must carry it too.
const { PageNotes } = await import('../src/main/browser/page-watch')

type FakeWin = BrowserWindow & { destroyed: boolean; destroy(): void }

const sent: Array<{ sender: WebContents; payload: Record<string, unknown> }> = []

const makeWindow = (id: number): FakeWin => {
  const win = {
    id,
    destroyed: false,
    isDestroyed() { return this.destroyed },
    on() { return win },
    getContentSize() { return [1280, 800] },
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

const stateOf = (convId: string, chatAreaWidth = 800) => ({ viewKind: 'chat', conversationId: convId, chatAreaWidth, browserActive: true })

const seedTab = (id: string, scopeId: string) => {
  ;(svc as unknown as { tabs: Map<string, unknown> }).tabs.set(id, {
    id, backendId: 'app-view', scopeId, origin: 'user', createdAt: '2026-10-31T00:00:00.000Z',
    tab: { close: async () => {} },
  })
}

const reset = () => {
  sent.length = 0
  winBySender.clear()
  for (const key of ['paneWindows', 'lastPanePush', 'lastShownFresh', 'lastPaneVisible', 'tabs', 'paneActiveTab', 'backends'] as const) {
    ;(svc as unknown as Record<string, Map<unknown, unknown>>)[key] = new Map()
  }
  ;(svc as unknown as { paneWidth: number | null }).paneWidth = null
  // 窗口大小与缩放（2026-11-28）：display 全局设置一并归零（默认 1280×720 / 自适应）。
  const display = svc as unknown as { paneViewportW: number; paneViewportH: number; paneZoom: number | null }
  display.paneViewportW = 1280
  display.paneViewportH = 720
  display.paneZoom = PANE_DEFAULT_ZOOM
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

  it('width drag clamps against the SENDER window’s chat area and pushes that width', async () => {
    const winA = makeWindow(1); const winB = makeWindow(2)
    const senderA = makeSender(); const senderB = makeSender()
    winBySender.set(senderA, winA); winBySender.set(senderB, winB)
    svc.handlePaneState(stateOf('conv_a', 800), senderA)
    svc.handlePaneState(stateOf('conv_b', 1300), senderB)
    sent.length = 0

    await svc.handlePaneWidth(5000, senderA) // absurd — clamps to chat 800 − 320 = 480

    for (const p of sendsTo(senderA)) expect(p.width).toBe(480)
    for (const p of sendsTo(senderB)) expect(p.width).toBe(480)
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

// ── 窗口大小与缩放（2026-11-28）：虚拟视口 + 缩放档的全局显示设置 ──────
// chip 一击 = 一个字段；service 合并持久化 → 重盖每个 guest 的 zoom → 回显
// 三字段（paneUpdateEquals 必须认识它们，否则仅 display 变化的 push 被吞）。
describe('窗口大小与缩放（pane display）', () => {
  it('handlePaneDisplay 合并持久化并向每个 sender 回显三字段', async () => {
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

    const d = svc as unknown as { paneViewportW: number; paneViewportH: number; paneZoom: number | null }
    expect(d.paneViewportW).toBe(390)
    expect(d.paneViewportH).toBe(844)
    expect(d.paneZoom).toBe(1.25)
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

  it('新窗口首挂即回显全局 display（syncPaneFor 随 pane 推送盖章）', async () => {
    await svc.handlePaneDisplay({ viewportW: 768, viewportH: 1024, zoom: 0.75 })
    const win = makeWindow(44)
    const sender = makeSender()
    winBySender.set(sender, win)
    svc.handlePaneState(stateOf('conv_a'), sender)
    const pushes = sendsTo(sender)
    const last = pushes[pushes.length - 1]
    expect(last.viewportW).toBe(768)
    expect(last.viewportH).toBe(1024)
    expect(last.zoom).toBe(0.75)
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

  it('handlePaneDisplay / handlePaneWidth 重盖每个 guest 的 zoom（webviewSlotGeometry 同源）', async () => {
    const win = makeWindow(46)
    const sender = makeSender()
    winBySender.set(sender, win)
    seedTab('t1', 'conv_a')
    svc.handlePaneState(
      { ...stateOf('conv_a'), webviewSlot: { x: 0, y: 0, width: 800, height: 450 } },
      sender,
    )
    const zooms: number[] = []
    const guest = { isDestroyed: () => false, setZoomFactor: (z: number) => { zooms.push(z) } }
    ;(svc as unknown as { backends: Map<string, unknown> }).backends.set('app-view', {
      guestOf: (id: string) => (id === 't1' ? guest : null),
      tabMeta: () => null,
      setOwner: () => {},
    })

    await svc.handlePaneDisplay({ viewportW: 390, viewportH: 844, zoom: null })
    expect(zooms[zooms.length - 1]).toBeCloseTo(
      webviewSlotGeometry(800, 450, 390, 844, null).zoom,
      12,
    )

    zooms.length = 0
    await svc.handlePaneWidth(500, sender)
    expect(zooms[zooms.length - 1]).toBeCloseTo(
      webviewSlotGeometry(800, 450, 390, 844, null).zoom,
      12,
    )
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

  it('chrome 底部工具条接线：单行常驻（设备下拉+宽高输入+缩放下拉），DOM 槽直接上报', async () => {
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
    // Wave 2/4：工具条菜单不再向 dock 报高度预留——webview 宿主在 DOM 层，
    // 菜单直接靠 z-index(1000) 覆盖；chrome 把内容槽矩形报给 WebviewTabHost。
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

  it('页签条空白区双击新建页签（Chrome 同款；页签/按钮上的双击不触发）', async () => {
    const { readFileSync } = await import('node:fs')
    const chrome = readFileSync('src/renderer/src/components/browser/BrowserPaneChrome.tsx', 'utf8')
    expect(chrome).toContain('data-pm-tabstrip')
    expect(chrome).toContain('onDoubleClick={handleTabStripDoubleClick}')
    const fn = chrome.match(/const handleTabStripDoubleClick = [\s\S]{0,320}/)
    expect(fn).toBeTruthy()
    expect(fn![0]).toContain("closest('[data-tab-id], button, input')")
    expect(fn![0]).toContain("onAction({ op: 'newTab' })")
  })

  it('新页签显示「新标签页」而非 about:blank（芯片 / ▾ 菜单 / tooltip 同源）', async () => {
    const { readFileSync } = await import('node:fs')
    const chrome = readFileSync('src/renderer/src/components/browser/BrowserPaneChrome.tsx', 'utf8')
    expect(chrome).toContain('const tabLabel = (tab: PaneTabInfo): string =>')
    expect(chrome).toContain("isFreshTabUrl(tab.url) ? t('browserPane.newTabPlaceholder')")
    // 芯片、菜单行、两处 tooltip 都改走 tabLabel，唯一直接拼 tab.title 的地方
    // 就是 tabLabel 自身。
    expect(chrome.match(/tab\.title \|\| tab\.url/g)?.length).toBe(1)
    // 芯片文本 / 菜单行文本 / 两处 tooltip title 共 4 处消费。
    expect(chrome.match(/tabLabel\(tab\)/g)?.length).toBe(4)
    expect(chrome.match(/title=\{tabLabel\(tab\)\}/g)?.length).toBe(2)
  })

  it('面板底色与乐观地址栏（用户 2026-12-16 卡顿裁定）：页面区走 --pm-pane-body，导航当帧显目标', async () => {
    const { readFileSync } = await import('node:fs')
    const chrome = readFileSync('src/renderer/src/components/browser/BrowserPaneChrome.tsx', 'utf8')
    // 面板底：2026-09-17 的「统一为白」被 12-16 的 #F4F4F5 裁定取代（同日由
    // #F2F2F2 修订），值在 palette 的 --pm-pane-body（暗色不跟翻，理由与钉值
    // 在 theme-palette.test）。
    expect(chrome).toContain("background: 'var(--pm-pane-body)'")
    // 空态 recents 卡片跟着翻白：#f7f8fa 会被 #f4f4f5 底吃掉，锚 data-pm-empty-recents
    // 之后的样式块，负扫旧值。
    const cardBlock = chrome.slice(chrome.indexOf('data-pm-empty-recents'), chrome.indexOf('data-pm-empty-recents') + 800)
    expect(cardBlock).toContain("'var(--pm-elevated)'")
    expect(cardBlock).not.toContain('--pm-wash-cool')
    // 乐观地址栏：navigateTo（历史/收藏/下拉行共用）与 navigateDraft（地址栏
    // 回车）都把目标留在草稿里——权威更新要等主进程 goto commit，清空草稿会
    // 回落旧 URL，慢站点上就是一拍「点了没反应」。
    expect(chrome).toContain('setDraft({ tabId: activeId, text: target })')
    expect(chrome).toContain('setDraft({ tabId: activeId, text: activeTab ? url : typed })')
    // 主进程侧：navigate 在 entry 落定后、ensureLivePage/goto 之前推一次 pane
    // 状态——新建页签铸造完（~300-700ms）页签条就得见到，不等页面 commit。
    const svc = readFileSync('src/main/browser/BrowserService.ts', 'utf8')
    const nav = svc.match(
      /const entry = action\.tabId \? this\.resolveTab\(action\.tabId, scope\) : \(this\.activePaneEntry\(scope\) \?\? \(await this\.createUserPaneTab\(scope, win\.id\)\)\)([\s\S]{0,900})/,
    )
    expect(nav).toBeTruthy()
    const seg = nav![1]
    const pushAt = seg.indexOf('this.syncPane()')
    expect(pushAt).toBeGreaterThanOrEqual(0)
    expect(pushAt).toBeLessThan(seg.indexOf('ensureLivePage'))
    expect(pushAt).toBeLessThan(seg.indexOf('page.goto'))
  })
})

// ── 后台标签页自动激活（2026-11-13 四轮实测的阻断级问题）──────────────
// 后台 tab 的页面视口若被压到 0×0，innerWidth 与一切元素矩形归零——可见性
// 检查必然超时。观察/交互命令必须先把标签页切到窗格前台；窗格折叠
// （browserActive=false）时视口依赖命令快速失败并点名原因。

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
