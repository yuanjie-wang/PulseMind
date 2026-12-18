// ── App-view pane layout math (A-M5) ──
// Pure geometry shared by the renderer chrome (DOM) and the main-process dock
// (native WebContentsView bounds) — both must agree on every pixel, so the
// rules live here and are unit-tested. Decisions (2026-09-13): strict 16:9
// WebView, vertically centered below the chrome; pane width default 30% of
// the chat area, draggable, remembered globally in settings. Ceiling
// (2026-10-30, user ruling): the chat column keeps a FIXED 320px floor
// instead of the old 60%-ratio share.

/** Chrome rows above the WebView, measured from the pane's top: the
 *  workbench's tool-tab strip (32px, PLAN-workbench W4) + the browser pane's
 *  own tab strip (32px) + address bar (36px). Shared by the renderer chrome
 *  and the main-process dock — both must agree on every pixel. */
export const PANE_CHROME_HEIGHT = 100
/** 浏览器主视图卡头顶的 chrome 行高（PLAN-layout-modes 2026-11-03）：
 *  pane 页签条 32 + 地址行 36 = 68——主视图卡没有工作台页签条（它整卡就是
 *  浏览器），比侧栏形态的 PANE_CHROME_HEIGHT 少了那 32px 页签条。 */
export const PRIMARY_PANE_CHROME_HEIGHT = 68
export const PANE_MIN_WIDTH = 320
/** Drag ceiling input: the chat column keeps this fixed floor (2026-10-30,
 *  replacing the old PANE_MAX_CHAT_RATIO=0.6 percentage ceiling — the floor
 *  is deliberately its own constant even though the value matches
 *  PANE_MIN_WIDTH today, so tuning one never silently moves the other). */
export const CHAT_AREA_MIN_WIDTH = 320
/** First-open default before the user drags. */
export const PANE_DEFAULT_CHAT_RATIO = 0.3
/** Left-edge drag handle thickness (renderer DOM). */
export const PANE_DRAG_HANDLE_WIDTH = 6
/** The chat/pane divider is the workbench pane's own 1px CSS border —
 *  renderer DOM — and a native WebContentsView paints over DOM, so the
 *  WebView is inset past it (one px narrower) or a loaded page hides the
 *  divider. */
export const PANE_BORDER_WIDTH = 1

// ── 主窗工作台卡片化（2026-11-03，参考沉浸卡片语言）──
// 工作台面板收成圆角卡：四周 5px 窗口边距 + 列间 5px gap + 1px 卡边框
// （ChatView 的 card 形态，主窗 App.tsx 与会话弹出窗口 PopoutApp 都传入——
// 2026-11-04 两窗统一；项目沉浸窗口走自己的 ProjectExplorer 三列卡）。
// 浏览器 tab 在前时原生 view 必须收进卡的内容盒——三个 inset 语义见
// BrowserPaneState（沉浸右卡同款：右缘不含边框，由 webviewBox 自身的内缩
// 吸收；上/下含边框）。渲染端在 card 形态随状态携带，缺省不携带 = 旧几何。
export const WORKBENCH_CARD_MARGIN = 5
/** TITLE_BAR_HEIGHT 之下再下推：窗口边距 + 卡上边框。 */
export const WORKBENCH_CARD_TOP_INSET = WORKBENCH_CARD_MARGIN + PANE_BORDER_WIDTH
/** 距窗口右缘收进：窗口边距（卡右边框由 webviewBox 的内缩吸收）。 */
export const WORKBENCH_CARD_RIGHT_INSET = WORKBENCH_CARD_MARGIN
/** 距窗口底缘收进：窗口边距 + 卡下边框。 */
export const WORKBENCH_CARD_BOTTOM_INSET = WORKBENCH_CARD_MARGIN + PANE_BORDER_WIDTH

// ── Pane session contract ──
// Pane tabs ride their own persistent session, never defaultSession. The
// reason is zoom (2026-10-06: 整体界面被缩放): Electron's setZoomFactor
// persists PER HOST NAME (scheme and port ignored) into the session's
// per_host_zoom_levels, and the dock stamps every pane page at
// zoomForWidth(width) ≈ 0.33×. While the pane shared the default session,
// any host it visited — including localhost — carried that stamp, and the
// main window loading a different port on the same host inherited it: the
// whole app UI rendered at a third of its size, surviving restarts. The
// persist: prefix keeps the pane's own cookies/storage across restarts, so
// the pane trades login-state sharing with the app session for zoom (and
// storage) isolation — that trade was the point.
export const PANE_SESSION_PARTITION = 'persist:pane'

// ── Pane state contract (A-M5) ──
// Renderer → main: what is on screen (drives fold/restore and width clamping).
export interface BrowserPaneState {
  viewKind: string
  conversationId: string | null
  chatAreaWidth: number
  /** PLAN-workbench W3: false while the workbench shows a non-browser tab —
   *  the native WebView folds (tabs stay alive), the chrome stays put.
   *  Absent/true = the browser tab is frontmost. */
  browserActive?: boolean
  /** PLAN-browser-pane-ux T3.5: pixel height of chrome UI that overhangs the
   *  webview area (the address bar's suggestion dropdown). A WebContentsView
   *  paints ABOVE all DOM, so an open dropdown is invisible unless the dock
   *  shifts the webview down by exactly this much. 0/absent = closed. */
  chromeOverlayHeight?: number
  // ── 沉浸窗口几何补偿（2026-10-31，三面板右卡）──
  // dock.layout 写死「原生 view 贴窗口右缘、从 TITLE_BAR_HEIGHT 下开始」；沉浸
  // 窗口的右卡是圆角卡片（5px 窗口边距 + 1px 卡边框）且顶部还有面板切换器行，
  // 原生 view 必须收进卡的内容盒。三个 inset 缺省 0/absent = 主窗与 popout 的
  // 旧几何逐字节不变。
  /** TITLE_BAR_HEIGHT 之下再下推的 px（窗口边距 + 卡边框 + 切换器行高）。 */
  topInset?: number
  /** 距窗口右缘收进的 px（窗口边距；卡边框由 webviewBox 自身的 2px 内缩吸收）。 */
  rightInset?: number
  /** 距窗口底缘收进的 px（窗口边距 + 卡边框）——available 高度随之收窄。 */
  bottomInset?: number
  /** 直通面板宽度（沉浸浏览器面板占满右卡，没有「挤占聊天」的侧栏关系，
   *  绕开 clampPaneWidth 的 chatArea−640 数学）。absent = 走旧 clamp。 */
  paneWidth?: number
  /** 浏览器主视图模式（PLAN-layout-modes 2026-11-03）：原生 view 头顶的
   *  chrome 行高。侧栏形态 = 工作台页签条 32 + pane 页签条 32 + 地址行 36
   *  = PANE_CHROME_HEIGHT(100)；主视图卡没有工作台页签条，只有 32+36=68。
   *  absent = 100（侧栏形态逐字节不变）。 */
  chromeHeight?: number
  /** 浮窗让位（十三期）：原生 view 画在一切 DOM 之上，左侧边栏/dock 的下拉
   *  浮窗右侵/左侵进浏览器主卡时会被遮挡。渲染端量出浮窗越过 webview 左/
   *  右缘的 px 推过来，dock 把 view 的左/右缘临时内收让出浮窗（裁剪而非缩
   *  放——zoom 按原 width 计算，页面不 reflow），浮窗关闭即归零。absent = 0。 */
  leftOverlay?: number
  rightOverlay?: number
  /** 底部工具条（2026-11-28）：chrome 在 webview 区域**下方**常驻一行工具条
   *  （终端类型 + 缩放），WebContentsView 画在一切 DOM 之上，dock 必须从可
   *  用区底部预留它的实测高度（ResizeObserver，展开自定义行时变高）。absent
   *  /0 = 不预留（旧推送者/未挂载时，旧几何不变）。 */
  bottomToolbarHeight?: number
  /** `<webview>` DOM slot rect (viewport coordinates) reported by the chrome
   *  — the persistent tab host positions itself over this box; the freeze
   *  frame also uses it as the snapshot box while the dock tax is retired. */
  webviewSlot?: PaneBox
}

/** One pane guest tab mirrored by main for renderer `<webview>` recovery. */
export interface PaneGuestTab {
  tabId: string
  url: string
  title: string
  origin: 'user' | 'agent'
  scopeId: string
  ownerWindowId?: number
  active: boolean
}

export interface PaneGuestCreatedPayload {
  tabId: string
  webContentsId: number
}

export interface PaneGuestAttachedPayload {
  tabId: string
  webContentsId?: number
}

export interface PaneGuestDestroyedPayload {
  tabId: string
  webContentsId?: number
}

export type PaneGuestEnsurePayload = PaneGuestTab
export interface PaneGuestRemovePayload {
  tabId: string
}

/** One row in the pane's tab strip. */
export interface PaneTabInfo {
  id: string
  url: string
  title: string
  active: boolean
}

/** Main → renderer: the pane snapshot the chrome and chat layout render from. */
export interface BrowserPaneUpdate {
  visible: boolean
  width: number
  conversationId: string | null
  tabs: PaneTabInfo[]
  /** 窗口大小与缩放（2026-11-28）：全局显示设置的回显，chrome 的 popover
   *  按它渲染选中态。main 是唯一生产者，字段恒有值。 */
  viewportW: number
  viewportH: number
  /** null = 自适应（按面板宽 fit 视口宽）；number = 绝对 zoom 档。 */
  zoom: number | null
  /** True when the active non-fresh pane tab should be visible in the DOM
   *  slot (chat view + browser frontmost). Absent in legacy snapshots = true. */
  webviewVisible?: boolean
}

/** Renderer → main: one display-settings change from the pane chrome's
 *  窗口大小与缩放 popover. All fields optional — the service merges onto its
 *  current globals (one chip = one field). */
export interface PaneDisplayInput {
  viewportW?: number
  viewportH?: number
  zoom?: number | null
}

/** User gestures from the pane chrome (tab strip, address bar, buttons). */
export type BrowserPaneAction =
  | { op: 'newTab' }
  | { op: 'selectTab'; tabId: string }
  | { op: 'closeTab'; tabId: string }
  /** Address-bar navigation. `tabId` is absent when the pane has no tab open
   *  yet — the address then means "open a tab and go there", which the service
   *  fulfils. The chrome cannot mint the id itself: main owns tab ids and only
   *  reports them on the next pane update. */
  | { op: 'navigate'; tabId?: string; url: string }
  | { op: 'back'; tabId: string }
  | { op: 'forward'; tabId: string }
  | { op: 'reload'; tabId: string }
  | { op: 'openExternal'; url: string }

export interface PaneBox {
  /** Native WebView bounds, relative to the window content area. */
  x: number
  y: number
  width: number
  height: number
}

// ── 冻结帧（2026-11-21，PLAN 方案 ③）──
// 整窗浮层（Modal / ⌘K / 遮罩）打开时原生 view 只能折叠让开，否则弹窗被页面
// 整个吞掉。折叠后卡片是空白——冻结帧就是折叠**之前**抓下的那一屏，按 view
// 自己的落位矩形铺回 DOM（DOM 在遮罩之下、view 之上，观感是「页面定格」而不是
// 「页面消失」）。
//
// `box` 由主进程给出而不是渲染端复算：dock 是唯一算得出这个矩形的地方（它手里
// 有 clamped 的 paneWidth、三向 inset、16:9 居中的完整口径），渲染端再算一遍就
// 有了两套几何——正是「面板看着对齐、实际差 1px 查不出根因」的来源。
export interface PaneFreezeFrame {
  /** `data:image/png;base64,…` — 页面此刻的一帧，尺寸即 view 的物理像素。 */
  src: string
  box: PaneBox
}

// ── window.open routing (2026-09-28) ──
// A page inside the pane that calls window.open — or a target=_blank link —
// used to hit Electron's DEFAULT handler, which spawns a real OS window
// floating over the app (user report 2026-09-28: 「会出现一个新窗口，而不是
// 在内置浏览器中增加一个新页签」). The pane tab's setWindowOpenHandler
// classifies every request through this pure function and denies it; the
// survivors are re-opened by BrowserService as pane tabs of the OPENER's own
// conversation. Discardable shapes (about:blank write-backs, downloads) die
// here — one place, unit-covered, so the Electron side stays a thin pipe.

/** The form POST a `target=_blank` submission carries (Electron
 *  HandlerDetails.postBody): the deny-and-reopen round trip must replay it,
 *  or SSO / gateway jumps silently downgrade to GET in the pane tab
 *  (review_20260929 中7). String payload only — Electron's UploadFile
 *  chunks (file inputs) are dropped. */
export interface WindowOpenPostBody {
  data: string
  contentType?: string
}

export type WindowOpenRoute =
  /** Open as a new pane tab in the opener's conversation. `postBody`/
   *  `referrer` ride along only when the open carried them. */
  | { action: 'tab'; url: string; postBody?: WindowOpenPostBody; referrer?: string }
  /** Not pane content — the caller gates it through safeExternalUrl and
   *  hands it to the OS launcher (mailto:, custom protocols). */
  | { action: 'external'; url: string }
  /** Deny and do nothing. */
  | { action: 'ignore' }

/** Classify one window-open request from a pane page. `disposition` is
 *  Electron's own (this is only ever called from setWindowOpenHandler).
 *  `postBody`/`referrer` are the HandlerDetails fields, passed through
 *  structurally so this stays Electron-import-free: postBody.data is
 *  Electron's UploadData[] (rawData chunks) and is decoded to one string. */
export function routeWindowOpen(rawUrl: string, disposition: string, postBody?: { data?: unknown; contentType?: string }, referrer?: string): WindowOpenRoute {
  // A download is not a window: the session's will-download hook already
  // routes it (user → ~/Downloads, agent → the conversation workspace).
  // Minting a tab here would park an empty page next to the download.
  if (disposition === 'save-to-disk') return { action: 'ignore' }
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  // `window.open('')` + the opener writes into the window cannot be
  // honoured: the denied window.open returns null to the page, so nothing
  // can reach a tab we mint — a blank pane tab would be dead weight.
  if (!url || /^about:/i.test(url)) return { action: 'ignore' }
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const chunks = Array.isArray(postBody?.data)
        ? (postBody.data as Array<{ type?: string; bytes?: Uint8Array }>).filter(
            (p): p is { type: string; bytes: Uint8Array } => p?.type === 'rawData' && p.bytes != null,
          )
        : []
      const total = chunks.reduce((n, c) => n + c.bytes.byteLength, 0)
      const merged = new Uint8Array(total)
      let off = 0
      for (const c of chunks) {
        merged.set(c.bytes, off)
        off += c.bytes.byteLength
      }
      const data = total > 0 ? new TextDecoder().decode(merged) : ''
      return {
        action: 'tab',
        url: parsed.toString(),
        ...(data ? { postBody: { data, contentType: postBody?.contentType || 'application/x-www-form-urlencoded' } } : {}),
        ...(referrer ? { referrer } : {}),
      }
    }
  } catch {
    return { action: 'ignore' }
  }
  return { action: 'external', url }
}

/** Clamp a desired pane width against the chat area. `chatAreaWidth` is the
 *  width of the chat column (window content minus sidebar), as measured by
 *  the renderer. The pane may grow until the chat column is down to its
 *  fixed CHAT_AREA_MIN_WIDTH floor; below a chat area of 640 the floor and
 *  the pane's own minimum collide and the pane pins at PANE_MIN_WIDTH. */
export function clampPaneWidth(desired: number, chatAreaWidth: number): number {
  const max = Math.max(PANE_MIN_WIDTH, chatAreaWidth - CHAT_AREA_MIN_WIDTH)
  return Math.min(Math.max(Math.round(desired), PANE_MIN_WIDTH), max)
}

/** First-open width for a given chat area. */
export function defaultPaneWidth(chatAreaWidth: number): number {
  return clampPaneWidth(Math.floor(chatAreaWidth * PANE_DEFAULT_CHAT_RATIO), chatAreaWidth)
}

/** The viewport width pages are authored against — the pane scales pages
 *  down from here so a 16:9 box shows the WHOLE page, proportionally
 *  (setZoomFactor), instead of cropping a 1:1 render. Matches the managed
 *  backend's viewport. */
export const PANE_DESIGN_WIDTH = 1280

/** Proportional page scale for a pane width: pane / design width, never
 *  above 1 (no pointless zoom-in on wide panes), floored so tiny panes stay
 *  at least legible-ish. */
export function zoomForWidth(paneWidth: number): number {
  return Math.min(1, Math.max(0.2, paneWidth / PANE_DESIGN_WIDTH))
}

// ── 窗口大小与缩放（2026-11-28）──
// 页面按多大「虚拟窗口」渲染 + 内容缩放档，全局显示设置（settings.browser，
// paneWidth 同款）。默认视口 1280×720 与旧几何逐字节一致：720/1280 恰为
// webviewBox 硬编码的 16:9，paneZoomFor 自适应分支与 zoomForWidth 同值。
export interface PaneViewportPreset {
  w: number
  h: number
}

export const PANE_DEFAULT_VIEWPORT: PaneViewportPreset = { w: 1280, h: 720 }

/** 终端类型（2026-11-28 工具条二刀，参考 ZCode 同款）：命名的设备档。 */
export type PaneDeviceType = 'phone' | 'tablet' | 'desktop' | 'slide'

/** 终端类型 → 视口（工具条预设下拉的选项集）。手机/平板给竖版（页面按移动/
 *  平板布局渲染），桌面 = 默认档（与旧几何逐字节一致），幻灯片 = 16:9 全高清
 *  （ZCode 同款档位语义）。自定义不进这张表——它由始终可见的宽×高输入框
 *  承载（ZCode 同款：custom 只是「无预设命中」的显示态，不可点选）。 */
export const PANE_DEVICE_PRESETS: Array<PaneViewportPreset & { type: PaneDeviceType }> = [
  { type: 'desktop', w: 1280, h: 720 },
  { type: 'phone', w: 390, h: 844 },
  { type: 'tablet', w: 768, h: 1024 },
  { type: 'slide', w: 1920, h: 1080 },
]

/** 当前视口命中的终端类型；不在设备档里（手输尺寸）= 'custom'。 */
export function paneDeviceOf(w: number, h: number): PaneDeviceType | 'custom' {
  for (const p of PANE_DEVICE_PRESETS) {
    if (p.w === w && p.h === h) return p.type
  }
  return 'custom'
}

/** 自定义视口的合法区间（共享单一事实源：工具条输入框校验与主进程
 *  validViewportDim 同源，改一处两边跟）。 */
export const PANE_VIEWPORT_MIN = 240
export const PANE_VIEWPORT_MAX = 7680

/** 缩放档位（绝对 zoom；「自适应」= null，不在此列）。 */
export const PANE_ZOOM_PRESETS = [0.5, 0.75, 1, 1.25, 1.5]

/** 面板底部工具条的固定高度（2026-11-28 二刀，参考 ZCode h-8 单行条）：
 *  32px 控件行 + 1px border-top = 33。chrome DOM 画在 webview 区域**下方**，
 *  dock 以此从可用区底部预留（BrowserPaneState.bottomToolbarHeight）；工具条
 *  内的下拉菜单向上打开、盖进 webview 区域，其打开期间的实测高度随同一
 *  字段追加（binding：常量 + 菜单实测高度）。 */
export const PANE_TOOLBAR_HEIGHT = 33

/** webviewBox 的显示框宽高比（h/w）。非正/非法输入回落 16:9——dock 手里的
 *  视口值经过校验，这是最后一道兜底。 */
export function webviewAspect(viewportW: number, viewportH: number): number {
  if (!Number.isFinite(viewportW) || !Number.isFinite(viewportH) || viewportW <= 0) return 9 / 16
  return Math.max(0.2, Math.min(4, viewportH / viewportW))
}

/** Fit-zoom floor/ceiling (adaptive): never zoom in past 100%, never below
 *  0.2 (legibility). Shared by the width-only formula below and the display
 *  geometry's contain fit — one rule, two callers. */
function clampFitZoom(scale: number): number {
  return Math.min(1, Math.max(0.2, scale))
}

/** The zoom actually stamped on a pane page, width-only form (kept for the
 *  dock's did-navigate fallback and unit coverage): 自适应 = fit the whole
 *  viewport width into the given content width (zoomForWidth semantics,
 *  denominator swapped for the chosen viewport); a fixed档 is absolute
 *  (1 = the page lays out at the pane's own width, Chrome's Ctrl-0
 *  semantics). The display BOX and its zoom are composed in
 *  `paneDisplayGeometry` — this is only the zoom half. */
export function paneZoomFor(paneWidth: number, viewportWidth: number, zoomOverride?: number | null): number {
  const fit = clampFitZoom(paneWidth / Math.max(1, viewportWidth))
  if (zoomOverride == null || !Number.isFinite(zoomOverride)) return fit
  return Math.min(3, Math.max(0.25, zoomOverride))
}

/** 显示几何的唯一合成点（2026-12-01，修「手机 + 自适应」不撑满/不留白的
 *  真实根因）：显示框与页面 zoom 必须出自**同一个 scale**，否则页面在框里
 *  要么被裁切、要么在框里留白。
 *
 *  - 自适应（zoomOverride 缺席/null）：把虚拟视口**整块**（宽与高都量）等比
 *    装进可用区，scale = min(1, 可用宽/视口宽, 可用高/视口高)。竖版视口
 *    （手机 390×844）因此由高度约束：显示框上下撑满可用区、左右按比例留白
 *    并在面板内居中。旧实现只按面板宽推框（height = width × aspect 再被可用
 *    高度钳住），zoom 却仍按面板宽 fit——竖版页面整屏被裁掉下半，永远看不到
 *    底部，也没有左右留白。
 *  - 横版视口仍由宽度约束，与旧 16:9 几何逐字节一致；只有「宽度 fit 后
 *    高度装不下」的宽扁面板才改为高度 fit（旧实现是纵向裁切）。
 *  - 固定档保持既有语义：绝对 zoom，显示框按面板宽撑满 + 视口比例，横向
 *    溢出是真实浏览器的裁切语义。
 */
export function paneDisplayGeometry(
  paneWidth: number,
  paneTop: number,
  paneHeight: number,
  chromeHeight: number,
  viewportW: number,
  viewportH: number,
  zoomOverride?: number | null,
): { box: PaneBox; zoom: number } {
  const contentWidth = Math.max(0, Math.round(paneWidth) - PANE_BORDER_WIDTH * 3)
  const available = Math.max(0, paneHeight - chromeHeight)
  const vw = Number.isFinite(viewportW) && viewportW > 0 ? Math.round(viewportW) : PANE_DEFAULT_VIEWPORT.w
  const vh = Number.isFinite(viewportH) && viewportH > 0 ? Math.round(viewportH) : PANE_DEFAULT_VIEWPORT.h
  if (zoomOverride != null && Number.isFinite(zoomOverride)) {
    const box = webviewBox(paneWidth, paneTop, paneHeight, chromeHeight, webviewAspect(vw, vh))
    return { box, zoom: paneZoomFor(contentWidth, vw, zoomOverride) }
  }
  // 视口整块装配：宽、高取更紧的一轴；zoom 与盒子共用同一 scale。
  const zoom = clampFitZoom(Math.min(contentWidth / vw, available / vh))
  const width = Math.max(0, Math.min(contentWidth, Math.round(vw * zoom)))
  const height = Math.max(0, Math.min(available, Math.round(vh * zoom)))
  // 横向居中（旧全宽时 x 恰为 2，与 webviewBox 的 divider 内缩一致）；
  // 纵向撑满时 y 贴 chrome 顶，装得下时沿用旧几何的垂直居中。
  const x = PANE_BORDER_WIDTH * 2 + Math.max(0, Math.floor((contentWidth - width) / 2))
  const y = paneTop + chromeHeight + Math.max(0, Math.floor((available - height) / 2))
  return { box: { x, y, width, height }, zoom }
}

/** `<webview>` slot geometry: the DOM content slot is the full pane box minus
 *  chrome (already measured by BrowserPaneChrome). Feed that slot as the
 *  available area so the renderer tab host and the main-process zoom re-stamp
 *  agree on one box + zoom pair (no second geometry). */
export function webviewSlotGeometry(
  slotWidth: number,
  slotHeight: number,
  viewportW: number,
  viewportH: number,
  zoomOverride?: number | null,
): { box: PaneBox; zoom: number } {
  const w = Math.max(0, Math.round(slotWidth))
  const h = Math.max(0, Math.round(slotHeight))
  // paneDisplayGeometry subtracts PANE_BORDER_WIDTH*3 from paneWidth; add it
  // back so the returned box's width budget is exactly the slot width.
  const g = paneDisplayGeometry(w + PANE_BORDER_WIDTH * 3, 0, h, 0, viewportW, viewportH, zoomOverride)
  // paneDisplayGeometry's x carries the old 2px divider inset (paneWidth had
  // +3 for the border); a DOM slot already excludes its border, so shift x
  // back so the display box is relative to the slot and fits inside it.
  return { box: { ...g.box, x: Math.max(0, g.box.x - PANE_BORDER_WIDTH * 2) }, zoom: g.zoom }
}

/** 收藏键的规范化（PLAN-browser-favorites L3）：host 小写、去尾斜杠、去
 *  hash——`https://a.com/b` 与 `https://A.com/b/#top` 是同一条收藏。查询
 *  串保留（不同参数常常是不同页面）。非 http(s) 原样返回 trim 后的值，
 *  空/null 返回空串（调用方拒收）。 */
export function normalizeFavoriteUrl(raw: string): string {
  const input = (raw ?? '').trim()
  if (!input) return ''
  try {
    const u = new URL(input)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return input
    u.hash = ''
    u.hostname = u.hostname.toLowerCase()
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1)
    let out = u.toString()
    if (out.endsWith('/') && u.pathname === '/') out = out.slice(0, -1)
    return out
  } catch {
    return input
  }
}

/** 收藏行（下拉联想的输入形状）——与 HistorySuggestionRow 同构除来源。 */
export interface FavoriteSuggestionRow {
  url: string
  title: string | null
}

/** 下拉联想的合并（PLAN-browser-favorites M2）：收藏先于历史（收藏是刻意
 *  数据，访问历史是副产品），同 rank 内收藏按加入时间倒序。`rankHistorySuggestions`
 *  不动——它只管历史行；合并层把收藏置顶、去重（同 URL 只出现一次），再
 *  用历史填满 limit。 */
export function mergeSuggestions(
  text: string,
  favorites: Array<FavoriteSuggestionRow & { createdAt?: number }>,
  history: Array<{ url: string; title: string | null; visitCount?: number; lastVisitAt?: number }>,
  limit = 8,
): MergedSuggestion[] {
  const needle = text.trim().toLowerCase()
  const matches = (row: { url: string; title: string | null }): boolean =>
    !needle || row.url.toLowerCase().includes(needle) || (row.title ?? '').toLowerCase().includes(needle)

  const seen = new Set<string>()
  const out: MergedSuggestion[] = []

  const favs = [...favorites].filter(matches).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  for (const f of favs) {
    const key = normalizeFavoriteUrl(f.url)
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ url: f.url, title: f.title, favorite: true })
    if (out.length >= limit) return out
  }

  // 历史行按 rankHistorySuggestions 的口径交给调用方排好序；这里只去重填空。
  for (const h of history) {
    if (out.length >= limit) break
    const key = normalizeFavoriteUrl(h.url)
    if (seen.has(key)) continue
    if (!matches(h)) continue
    seen.add(key)
    out.push({ url: h.url, title: h.title, favorite: false })
  }
  return out
}

/** Address-bar normalization: bare hosts like `mail.163.com` or
 *  `localhost:5173` become `https://…` — the URL whitelist requires a scheme
 *  and a real browser completes one silently. Anything already schemed
 *  passes through untouched. */
export function normalizeAddressBarInput(raw: string): string {
  const input = raw.trim()
  if (/^(https?:\/\/|about:)/i.test(input)) return input
  return `https://${input}`
}

/** What one navigation writes into `browser_history`. The recorded URL is the
 *  address the USER committed (address bar / popup target), never where a
 *  redirect chain landed — user 2026-11-09：先打开 A，自动跳转到 B、再点进 C，
 *  记录里只该有 A。A 302 and a client-side jump both resolve under B, so
 *  reading page.url() after goto invents a row for a destination nobody typed.
 *
 *  Returns null when the navigation is not a visit at all: it never committed
 *  (`finalUrl` still the page we were on) or it landed on about:/chrome-error:
 *  — 导航失败或空页签的落点，记进去只会在联想里冒出噪声行（用户库里的
 *  about:blank 行即此洞）。
 *
 *  `finalTitle` is borrowed ONLY when the landing IS the start address: after a
 *  redirect that title belongs to another page, and stamping it on the start
 *  address would label a short link with the destination's name. `undefined`
 *  keeps whatever title the row already had (the store's COALESCE). */
export function historyVisitFor(startUrl: string, beforeUrl: string, finalUrl: string, finalTitle?: string): { url: string; title?: string } | null {
  if (!startUrl || !finalUrl) return null
  if (finalUrl === beforeUrl) return null
  if (/^(about:|chrome-error:)/i.test(finalUrl)) return null
  const landedOnStart = sameHref(startUrl, finalUrl)
  return { url: startUrl, title: landedOnStart && finalTitle ? finalTitle : undefined }
}

/** href-level equality: the two sides come from different normalizers
 *  (assertAllowedUrl's URL.toString() vs Chromium's page.url()), so a bare
 *  trailing slash must not read as a redirect. Unparseable input compares
 *  literally. */
function sameHref(a: string, b: string): boolean {
  if (a === b) return true
  try {
    return new URL(a).href === new URL(b).href
  } catch {
    return false
  }
}

/** WebView box for a pane: 16:9 by default (the legacy hard-coded shape),
 *  vertically centered in the space below the chrome — or the chosen virtual
 *  viewport's aspect when one is set (`aspect` = h/w, from `webviewAspect`).
 *  The box is inset one px on EACH side (user ruling
 *  2026-09-21, 「左右各缩进去1px，高度同比缩小」): the pane's 1px left border
 *  is renderer DOM and a native WebContentsView paints above all DOM, so a
 *  view flush against it read as covering the chat scrollbar's last pixel —
 *  the view now starts a full px past the divider and stops a px short of the
 *  window's right edge, and the height follows the width's aspect. `x` is
 *  relative to the pane's left edge — the dock adds the pane origin. When the
 *  window is too short for the box (portrait viewports always are), it hugs
 *  the chrome (top-aligned) instead of overflowing. */
export function webviewBox(
  paneWidth: number,
  paneTop: number,
  paneHeight: number,
  chromeHeight: number = PANE_CHROME_HEIGHT,
  aspect: number = 9 / 16,
): PaneBox {
  // 1px divider + 1px clear on each side of the view: width = pane − 3.
  const width = Math.max(0, Math.round(paneWidth) - PANE_BORDER_WIDTH * 3)
  const height = Math.round(width * aspect)
  const available = Math.max(0, paneHeight - chromeHeight)
  const top = paneTop + chromeHeight + Math.max(0, Math.floor((available - height) / 2))
  return { x: PANE_BORDER_WIDTH * 2, y: Math.max(paneTop + chromeHeight, top), width, height: Math.min(height, available) }
}

/** True while a tab has nothing the user navigated to: '' (no URL reported
 *  yet) or about:blank (a just-opened tab). ONE predicate for two readers —
 *  the main-process dock folds a fresh tab so the renderer's empty state is
 *  visible (T4.3), and the renderer shows that empty state on it (T4.4); a
 *  second copy of this rule would fold one side while the other shows a page.
 *  A tab that navigated somewhere and came BACK to about:blank also reads
 *  fresh — a blank view is a blank view, and the empty state is nicer. */
export function isFreshTabUrl(url: string | null | undefined): boolean {
  return !url || url === 'about:blank'
}

/** Display host for a URL ('example.com'); unparseable input falls back to
 *  the input itself. */
export function hostLabel(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** One address-bar history suggestion (PLAN-browser-pane-ux T3.4). */
export interface HistorySuggestionRow {
  url: string
  title?: string | null
  visitCount?: number
  lastVisitAt?: number
}

export interface RankedSuggestion {
  url: string
  title: string
  /** host-prefix beats url-substring beats title-substring; peers by
   *  recency then visit count (裁定 L4's ordering, testable here). */
  rank: 0 | 1 | 2
}

/** One merged address-bar row (PLAN-browser-favorites M2): favorites first,
 *  history fills the rest — the dropdown renders the star off `favorite`. */
export interface MergedSuggestion {
  url: string
  title: string | null
  favorite?: boolean
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase()
  } catch {
    return ''
  }
}

function stripScheme(url: string): string {
  return url.replace(/^https?:\/\//i, '')
}

/**
 * Rank address-bar history rows against the typed text (pure — no IO, unit
 * covered in vitest): a host that STARTS WITH the text wins over a url that
 * merely contains it, which wins over a title match; peers order by
 * last_visit_at desc then visit_count desc. Rows that match nothing drop.
 * The typed text is compared SCHEME-LESS (same as the stored url): re-typing
 * the full "https://…" just visited — or a wrong-scheme variant of it — must
 * still联想 (user repro 2026-09-17: SQL LIKE matched, this ranker dropped the
 * row, dropdown never opened).
 */
export function rankHistorySuggestions(text: string, rows: HistorySuggestionRow[], limit = 8): RankedSuggestion[] {
  const needle = text.trim().toLowerCase()
  if (!needle) return []
  const bare = stripScheme(needle)
  const ranked: Array<RankedSuggestion & { lastVisitAt: number; visitCount: number }> = []
  for (const row of rows) {
    const url = row.url || ''
    const title = (row.title || '').toLowerCase()
    const host = hostOf(url)
    let rank: 0 | 1 | 2 | null = null
    if (host.startsWith(bare)) rank = 0
    else if (stripScheme(url).toLowerCase().includes(bare)) rank = 1
    else if (title.includes(needle)) rank = 2
    if (rank === null) continue
    ranked.push({
      url,
      title: row.title || url,
      rank,
      lastVisitAt: row.lastVisitAt ?? 0,
      visitCount: row.visitCount ?? 0,
    })
  }
  ranked.sort((a, b) => a.rank - b.rank || b.lastVisitAt - a.lastVisitAt || b.visitCount - a.visitCount || a.url.localeCompare(b.url))
  return ranked.slice(0, Math.max(0, limit)).map(({ url, title, rank }) => ({ url, title, rank }))
}
