// ── App-view dock (A-M5; per-window registry since PLAN-popout-browser-pane
// 2026-10-31) ──
// Host for the in-app browser pane's native WebContentsViews: every pane tab
// view is attached ONCE on first show and then stays mounted (PLAN T1.2 —
// remove/add throws away the compositor surface and forces a full
// recomposite, which was the visible part of 「页签慢、网页快」). Switching the
// visible tab is a bounds write: the active view gets the webview box, every
// other mounted view goes 0×0 (zero-size views are not painted), so at most
// one view is ever non-zero-sized and there is no z-order question. Folding
// is zero bounds, never destruction — tabs and running agent tasks survive
// panel switches (decision 2026-09-13: 折叠保留); `detach` is the destroy
// path only. The chrome (tab strip + address bar) is renderer DOM; this side
// only positions the native WebView below it, using the shared layout (16:9
// legacy default; the chosen virtual viewport's aspect since 2026-11-28, and
// its whole-viewport contain fit since 2026-12-01).
//
// ONE DOCK PER WINDOW (user ruling 2026-10-30: the popout window carries the
// browser pane too). The exported `appViewDock` is a REGISTRY over per-window
// dock instances, not a single slot: each window (main + conversation popouts)
// docks the tabs of the conversation IT shows, and the watch-guard chain
// (popout 置前守卫 / ⑦退 welcome / secondaryWatch) keeps one conversation in
// one window — so two windows' panes never contend for a view and can be up
// at the same time. Tab views are re-parentable across docks; `show` steals a
// view from another dock first (belt-and-suspenders for the watch race).
// Project windows stay excluded — their workbench is hidden entirely.

import { BrowserWindow, WebContentsView } from 'electron'
import { TITLE_BAR_HEIGHT } from '../../shared/window-chrome'
import { PANE_CHROME_HEIGHT, PANE_DEFAULT_VIEWPORT, PANE_TOOLBAR_HEIGHT, paneDisplayGeometry, paneZoomFor, type PaneBox } from '../../shared/browser/pane'

class AppViewDock {
  private window: BrowserWindow | null = null
  /** Views currently attached to the contentView (persistent mounting). */
  private mounted = new Set<WebContentsView>()
  private attached: WebContentsView | null = null
  private width = 380
  /** 页面的虚拟视口 + 缩放档（2026-11-28 窗口大小与缩放，全局设置经
   *  BrowserService.setDisplay 下发）：视口决定显示框宽高比与自适应 zoom
   *  的分母，档位为 null = 自适应。缺省 1280×720 / 自适应 = 旧几何逐字节
   *  不变（720/1280 恰为下方 webviewBox 缺省的 16:9）。 */
  private viewportW = PANE_DEFAULT_VIEWPORT.w
  private viewportH = PANE_DEFAULT_VIEWPORT.h
  private zoomOverride: number | null = null
  /** layout() 最后盖到当前 view 上的 zoom（paneDisplayGeometry 的产物）。
   *  did-navigate 重盖必须与显示框共用同一 scale：自适应竖版视口的 fit 分母
   *  是显示框自身（被可用高度约束后比面板窄），按面板宽复算会把整屏重新
   *  撑出框外。null = layout 还没跑过，重盖回落宽度公式。 */
  private pageZoom: number | null = null
  private visible = false
  /** Extra px the chrome's floating overlay (suggestion dropdown) needs —
   *  the webview shifts down while it is open (T3.5), because a
   *  WebContentsView paints above all DOM. */
  private chromeOverlay = 0
  /** 原生 view 头顶的 chrome 基础行高。侧栏形态 = PANE_CHROME_HEIGHT(100，
   *  工作台页签条 32 + pane 页签条 32 + 地址行 36)；浏览器主视图卡没有工作台
   *  页签条，推送 chromeHeight=68 覆盖（PLAN-layout-modes 2026-11-03）。
   *  缺省 100 = 主窗侧栏与 popout 的旧几何逐字节不变。 */
  private chromeBase = PANE_CHROME_HEIGHT
  // 沉浸窗口几何补偿（2026-10-31）：右卡是圆角卡片 + 顶部面板切换器行，原生
  // view 要收进卡的内容盒。缺省全 0 = 主窗/popout 的旧几何逐字节不变。
  private topInset = 0
  private rightInset = 0
  private bottomInset = 0
  // 浮窗让位（PLAN-layout-modes 十三期）：DOM 浮窗（侧边栏/工具面板的下拉
  // 菜单）画不过原生 view，浮窗打开期间把 view 的左/右缘临时内收让出浮窗。
  // 裁剪不缩放——paneZoomFor 仍按 this.width 算，页面不 reflow。
  private leftOverlay = 0
  private rightOverlay = 0
  /** 底部工具条预留（2026-11-28）：chrome 在 webview 区域下方常驻一行工具条，
   *  WebContentsView 画在一切 DOM 之上——dock 从可用区底部扣掉它的实测高度
   *  （渲染端 ResizeObserver 上报，展开自定义行时变高）。0 = 不预留。 */
  private bottomReserve = 0
  /** layout() 最后一次真正写进 view 的矩形（窗口内容区坐标）。冻结帧抓图要
   *  按它铺回 DOM——折叠后 bounds 全零，抓图必须发生在折叠之前，且回的必须是
   *  同一个盒子；照公式再算一遍就多了一套几何。 */
  private lastBox: PaneBox | null = null

  attach(win: BrowserWindow): void {
    if (this.window === win) return
    this.window = win
    win.on('resize', () => this.layout())
    win.on('closed', () => {
      this.window = null
      this.attached = null
      this.mounted.clear()
    })
  }

  getWindow(): BrowserWindow | null {
    return this.window
  }

  isLive(): boolean {
    return this.window !== null && !this.window.isDestroyed()
  }

  /** Whether this dock currently holds `view` (mounted or visible) — the
   *  registry's holder lookup for view-routed detach/zoom re-stamps. */
  hasView(view: WebContentsView): boolean {
    return this.mounted.has(view) || this.attached === view
  }

  /** Make `view` the visible tab (null = nothing to show for this scope).
   *  First sighting mounts it; every switch after that is bounds-only. */
  show(view: WebContentsView | null): void {
    if (this.attached === view) {
      this.layout()
      return
    }
    this.attached = view
    if (view && !this.mounted.has(view)) {
      this.window?.contentView.addChildView(view)
      this.mounted.add(view)
    }
    this.layout()
  }

  /** Detach a view that is being destroyed — or being re-parented to another
   *  window's dock (the registry's `show` steals through here). */
  detach(view: WebContentsView): void {
    if (this.mounted.delete(view)) {
      this.window?.contentView.removeChildView(view)
    }
    if (this.attached === view) this.attached = null
    this.layout()
  }

  setWidth(px: number): void {
    const next = Math.max(0, Math.round(px))
    if (next === this.width) return
    this.width = next
    this.layout()
  }

  /** 窗口大小与缩放（2026-11-28）：全局显示设置落 dock——显示框与 zoom 由
   *  paneDisplayGeometry 一起合成（自适应 = 视口整块装进可用区），任一变化即
   *  重排。 */
  setDisplay(viewportW: number, viewportH: number, zoomOverride: number | null): void {
    const w = Math.max(1, Math.round(viewportW))
    const h = Math.max(1, Math.round(viewportH))
    const z = zoomOverride != null && Number.isFinite(zoomOverride) ? zoomOverride : null
    if (w === this.viewportW && h === this.viewportH && z === this.zoomOverride) return
    this.viewportW = w
    this.viewportH = h
    this.zoomOverride = z
    this.layout()
  }

  setVisible(visible: boolean): void {
    if (visible === this.visible) return
    this.visible = visible
    this.layout()
  }

  setChromeOverlay(px: number): void {
    const next = Math.max(0, Math.round(px))
    if (next === this.chromeOverlay) return
    this.chromeOverlay = next
    this.layout()
  }

  /** 浏览器主视图模式的 chrome 基础行高（68）；侧栏形态的推送缺省回落
   *  PANE_CHROME_HEIGHT——调用方始终传有效值，这里防御非正数。 */
  setChromeBase(px: number | undefined): void {
    const next = px == null || px <= 0 ? PANE_CHROME_HEIGHT : Math.round(px)
    if (next === this.chromeBase) return
    this.chromeBase = next
    this.layout()
  }

  /** 浮窗让位：浮窗打开期间 view 左/右缘的内收 px（渲染端量浮窗矩形算出）。
   *  只裁剪不缩放，随浮窗关闭归零。 */
  setSideOverlays(left: number, right: number): void {
    const l = Math.max(0, Math.round(left))
    const r = Math.max(0, Math.round(right))
    if (l === this.leftOverlay && r === this.rightOverlay) return
    this.leftOverlay = l
    this.rightOverlay = r
    this.layout()
  }

  /** 沉浸窗口的卡片几何（2026-10-31）：原生 view 收进右卡内容盒所需的三向
   *  inset，随 pane 状态推送更新。任一变化即重排。 */
  setInsets(top: number, right: number, bottom: number): void {
    const t = Math.max(0, Math.round(top))
    const r = Math.max(0, Math.round(right))
    const b = Math.max(0, Math.round(bottom))
    if (t === this.topInset && r === this.rightInset && b === this.bottomInset) return
    this.topInset = t
    this.rightInset = r
    this.bottomInset = b
    this.layout()
  }

  /** 底部工具条预留（2026-11-28）：渲染端实测的 chrome 底部工具条高度，随
   *  pane 状态推送更新（展开自定义行时变高）。任一变化即重排。 */
  setBottomReserve(px: number): void {
    const next = Math.max(0, Math.round(px))
    if (next === this.bottomReserve) return
    this.bottomReserve = next
    this.layout()
  }

  /** Re-apply the pane zoom to `view` — the did-navigate hook. Chromium
   *  loads each navigation at the target host's OWN persisted zoom level, so
   *  without a re-stamp a new page renders at the previous host's scale (or
   *  1.0) until the next layout event. No-op unless the view is the visible
   *  one: hidden views are 0×0 and get stamped by layout() when shown. */
  restampZoom(view: WebContentsView): void {
    if (this.visible && this.attached === view && this.width > 0) {
      view.webContents.setZoomFactor(this.pageZoom ?? paneZoomFor(this.width, this.viewportW, this.zoomOverride))
    }
  }

  private layout(): void {
    const win = this.window
    if (!win) return
    const showBox = this.visible && this.attached !== null && this.width > 0
    if (showBox && this.attached) {
      const [w, h] = win.getContentSize()
      const paneTop = TITLE_BAR_HEIGHT + this.topInset
      // 底部工具条（2026-11-28）从可用区底部扣掉：chrome DOM 的工具条行画在
      // 这段空间里，原生 view 不得压住它（它画在一切 DOM 之上）。
      // 两个「临时让位」必须与稳定几何分开（2026-12-01）：bottomReserve 里
      // 超出工具条常量的部分是向上打开的菜单，chromeOverlay 是地址栏下拉——
      // 它们只改变可见区域（裁剪/下推），不能让自适应 zoom 跟着抖：否则用户
      // 每点开一次设备/缩放菜单、每敲一个地址字符，整页都会缩放一下。
      const stableReserve = Math.min(this.bottomReserve, PANE_TOOLBAR_HEIGHT)
      const transientBottom = Math.max(0, this.bottomReserve - PANE_TOOLBAR_HEIGHT)
      const paneHeight = Math.max(0, h - paneTop - this.bottomInset - stableReserve)
      // 显示框 + zoom 出自同一 scale（2026-12-01）：自适应把虚拟视口整块
      // 装进稳定可用区——竖版（手机/平板）由高度约束，上下撑满、左右居中
      // 留白；横版仍由宽度约束（默认 1280×720 的旧 16:9 几何不变）。固定档
      // 仍按面板宽撑满 + 视口比例（横向溢出 = 真实浏览器的裁切语义）。
      const { box, zoom } = paneDisplayGeometry(
        this.width,
        paneTop,
        paneHeight,
        this.chromeBase,
        this.viewportW,
        this.viewportH,
        this.zoomOverride,
      )
      // 临时浮层只让位/裁剪：地址栏下拉把 view 下推，工具条菜单从底部再
      // 让出；页面 zoom 保持装框时的 scale，不 reflow。
      const contentTop = paneTop + this.chromeBase + this.chromeOverlay
      const contentBottom = Math.max(contentTop, paneTop + paneHeight - transientBottom)
      box.height = Math.min(box.height, Math.max(0, contentBottom - contentTop))
      box.y = Math.min(box.y + this.chromeOverlay, Math.max(contentTop, contentBottom - box.height))
      // The box's x is pane-relative (inset past the DOM-drawn divider); the
      // pane spans the rightmost `width` px of the content area — pulled in by
      // rightInset for the immersive card (its border is absorbed by
      // webviewBox's own 2px left inset and 1px right gap).
      box.x = Math.max(0, w - this.width - this.rightInset) + box.x
      // 浮窗让位（十三期）：左右缘内收让出 DOM 浮窗；zoom 保持装框时的
      // scale（浮窗开关不引发页面 reflow）。
      if (this.leftOverlay > 0 || this.rightOverlay > 0) {
        box.x += this.leftOverlay
        box.width = Math.max(0, box.width - this.leftOverlay - this.rightOverlay)
      }
      this.attached.setBounds(box)
      this.lastBox = box
      // 页面按虚拟视口布局、整块缩放到显示框：自适应 = 整页（宽与高）可见；
      // 固定档为绝对 zoom（100% = 页面按面板实际宽度 1:1 渲染），横向溢出即
      // 真实浏览器的裁切语义。
      this.pageZoom = zoom
      this.attached.webContents.setZoomFactor(zoom)
    }
    // Everyone but the active view idles at 0×0; folded = active bounds zero.
    for (const view of this.mounted) {
      if (showBox && view === this.attached) continue
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    }
    if (!showBox) this.lastBox = null
  }

  /** 当前可见 view 的落位矩形；折叠态/无 view 时为 null。冻结帧抓图前调用
   *  （此刻 view 还没折），拿到的是 layout 真正应用过的那个盒子。 */
  currentBox(): PaneBox | null {
    return this.visible && this.attached ? this.lastBox : null
  }
}

/**
 * The per-window registry exported as `appViewDock`. Callers that act on "the
 * window" keep their shape (`attach(win)`, and AppViewBackend's
 * `detach(view)` / `restampZoom(view)` route to whichever dock holds the
 * view); BrowserService's per-window pane flow addresses a specific window
 * via `dockFor`.
 */
class AppViewDockRegistry {
  private docks = new Map<number, AppViewDock>()

  /** Idempotent. Registers the window's dock (resize/closed listeners ride
   *  inside). The main window attaches at createWindow; a popout attaches on
   *  its first pane-state push. */
  attach(win: BrowserWindow): void {
    this.dockFor(win)
  }

  dockFor(win: BrowserWindow): AppViewDock {
    this.sweep()
    let dock = this.docks.get(win.id)
    if (!dock) {
      dock = new AppViewDock()
      dock.attach(win)
      this.docks.set(win.id, dock)
    }
    return dock
  }

  /** Make `view` the visible tab of `win`'s dock, re-parenting it away from
   *  any other dock first. Only ever fires on the watch-guard race (the same
   *  conversation momentarily claimed by two windows); the compositor-surface
   *  cost of a remove/add is the price of correctness there. */
  show(win: BrowserWindow, view: WebContentsView | null): void {
    if (view) {
      const holder = this.holderOf(view)
      const target = this.docks.get(win.id)
      if (holder && holder !== target) holder.detach(view)
    }
    this.dockFor(win).show(view)
  }

  setVisible(win: BrowserWindow, visible: boolean): void {
    this.dockFor(win).setVisible(visible)
  }

  setChromeOverlay(win: BrowserWindow, px: number): void {
    this.dockFor(win).setChromeOverlay(px)
  }

  /** 浏览器主视图模式的 chrome 基础行高，按窗口路由（PLAN-layout-modes）。 */
  setChromeBase(win: BrowserWindow, px: number | undefined): void {
    this.dockFor(win).setChromeBase(px)
  }

  /** 浮窗让位，按窗口路由（PLAN-layout-modes 十三期）。 */
  setSideOverlays(win: BrowserWindow, left: number, right: number): void {
    this.dockFor(win).setSideOverlays(left, right)
  }

  /** 沉浸窗口的三向 inset（2026-10-31），按窗口路由。 */
  setInsets(win: BrowserWindow, top: number, right: number, bottom: number): void {
    this.dockFor(win).setInsets(top, right, bottom)
  }

  /** 底部工具条预留（2026-11-28），按窗口路由。 */
  setBottomReserve(win: BrowserWindow, px: number): void {
    this.dockFor(win).setBottomReserve(px)
  }

  /** 该窗口此刻可见的 view 盒子（冻结帧抓图用）；没有 dock/没在显示时 null。 */
  currentBox(win: BrowserWindow): PaneBox | null {
    this.sweep()
    return this.docks.get(win.id)?.currentBox() ?? null
  }

  /** The view is being destroyed — drop it from whichever dock holds it. */
  detach(view: WebContentsView): void {
    this.holderOf(view)?.detach(view)
  }

  /** The did-navigate zoom re-stamp routes to the dock showing the view. */
  restampZoom(view: WebContentsView): void {
    this.holderOf(view)?.restampZoom(view)
  }

  /** Boot-race fallback: a browser tab created before ANY window pushed pane
   *  state still needs a push target (was: the main window's webContents). */
  anyLiveWindow(): BrowserWindow | null {
    this.sweep()
    for (const dock of this.docks.values()) {
      const win = dock.getWindow()
      if (win && !win.isDestroyed()) return win
    }
    return null
  }

  private holderOf(view: WebContentsView): AppViewDock | null {
    this.sweep()
    for (const dock of this.docks.values()) {
      if (dock.getWindow() && dock.hasView(view)) return dock
    }
    return null
  }

  /** destroy() does not emit 'closed', so a dead window can sit in the map —
   *  every access sweeps instead of trusting events. */
  private sweep(): void {
    for (const [id, dock] of this.docks) {
      const win = dock.getWindow()
      if (!win || win.isDestroyed()) this.docks.delete(id)
    }
  }
}

export const appViewDock = new AppViewDockRegistry()
export type { AppViewDock }
