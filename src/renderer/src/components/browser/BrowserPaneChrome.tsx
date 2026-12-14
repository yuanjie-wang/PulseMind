// ── Browser pane chrome (A-M5; PLAN-workbench W1) ──
// The in-app browser's user-facing controls: tab strip, address bar with
// back/forward/reload + open-external, and the bottom toolbar (终端类型 +
// 缩放档, 2026-11-28). The actual page is the native
// WebContentsView positioned by the main-process dock BELOW this chrome —
// heights must stay in sync via PANE_CHROME_HEIGHT (which includes the
// workbench's own tool-tab strip) and the toolbar's measured height (the dock
// reserves it at the bottom — a WebContentsView paints above all DOM).
// Positioning and the width drag handle belong to WorkbenchPane; this
// component fills its parent. The tab strip's two edges fade while a tab sits
// beyond them — the same affordance the file tab strip carries
// (common/StripEdgeFades, 2026-10-30 用户裁定).
//
// The far-left ▾ quick-switcher (2026-11-01, 用户裁定「页面页签交互与文件页签
// 一致」) mirrors WorkspaceTabStrip's: one dropdown listing every open tab,
// reachable no matter where the strip is scrolled. Picking a row is the very
// call a chip's click makes. It portals to body (the strip row clips overflow)
// and — because a WebContentsView paints above all DOM — the open menu rides
// the SAME overlay channel as the address suggestions dropdown, so the dock
// folds the webview away while either surface is open.

import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  DownOutlined,
  ExportOutlined,
  GlobalOutlined,
  PlusOutlined,
  ReloadOutlined,
  StarFilled,
  StarOutlined,
} from '@ant-design/icons'
import { Tooltip } from 'antd'
import { useTranslation } from '../../i18n/useTranslation'
import { StripEdgeFades, useStripFades } from '../common/StripEdgeFades'
import { ICON_BTN_CLASS, PRESS_CLASS } from '../common/press'
import {
  PANE_DEFAULT_VIEWPORT,
  PANE_DEVICE_PRESETS,
  PANE_TOOLBAR_HEIGHT,
  PANE_VIEWPORT_MAX,
  PANE_VIEWPORT_MIN,
  PANE_ZOOM_PRESETS,
  hostLabel,
  isFreshTabUrl,
  mergeSuggestions,
  normalizeAddressBarInput,
  normalizeFavoriteUrl,
  paneDeviceOf,
  rankHistorySuggestions,
  type BrowserPaneAction,
  type BrowserPaneUpdate,
  type HistorySuggestionRow,
  type MergedSuggestion,
  type PaneDeviceType,
} from '../../../../shared/browser/pane'
import { useBrowserPaneStore } from '../../stores/browserPaneStore'

interface Props {
  pane: BrowserPaneUpdate
  onAction: (action: BrowserPaneAction) => void
}

const ICON_BUTTON: React.CSSProperties = {
  width: 24,
  height: 24,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  borderRadius: 6,
  color: 'var(--pm-text-secondary)',
  flexShrink: 0,
  cursor: 'pointer',
}

/** 设备档的标签键（工具条触发钮与菜单行共用；文案在 browserPane 命名空间）。 */
const DEVICE_LABEL_KEYS: Record<PaneDeviceType, string> = {
  phone: 'browserPane.devicePhone',
  tablet: 'browserPane.deviceTablet',
  desktop: 'browserPane.deviceDesktop',
  slide: 'browserPane.deviceSlide',
}

/** 工具条下拉菜单（body portal，fixed 定位）的固定宽度。 */
const PANE_TOOLBAR_MENU_WIDTH = 200

/** 宽/高输入框样式：常态透明无边（ZCode 同款的极简数值框），非法红框示警。 */
const dimInputStyle = (invalid: boolean): React.CSSProperties => ({
  width: 52,
  height: 24,
  fontSize: 11,
  textAlign: 'center',
  padding: '0 4px',
  borderRadius: 6,
  border: invalid ? '1px solid var(--pm-error-status)' : '1px solid transparent',
  outline: 'none',
  color: 'var(--pm-text-strong)',
  background: 'transparent',
  flexShrink: 0,
  boxSizing: 'border-box',
})

export function BrowserPaneChrome({ pane, onAction }: Props) {
  const { t } = useTranslation()
  const active = pane.tabs.find((t) => t.active) ?? null
  // 乐观激活（PLAN-browser-pane-ux T1.1）：点击当帧生效，主进程快照到达即清
  // （main 是事实源）。目标页签的 url/title 从 pane.tabs 按 id 直接取，乐观 id
  // 对应的页签已被快照删除时自动回落到权威激活——地址栏、前进/后退/刷新、
  // 外开按钮全部读它，点击的视觉反馈不再等一个 IPC 往返。
  const optimisticActiveId = useBrowserPaneStore((s) => s.optimisticActiveId)
  const setOptimisticActive = useBrowserPaneStore((s) => s.setOptimisticActive)
  const activeId = optimisticActiveId && pane.tabs.some((t) => t.id === optimisticActiveId) ? optimisticActiveId : (active?.id ?? '')
  const activeTab = activeId ? (pane.tabs.find((t) => t.id === activeId) ?? null) : null
  // Address-bar draft, scoped to the tab it was typed in — switching tabs
  // naturally shows the new tab's URL without a reset effect.
  const [draft, setDraft] = useState<{ tabId: string; text: string | null }>({ tabId: '', text: null })
  // A pane with no tab yet is a real state (the workbench's 浏览器 tab can be
  // opened before anything created one), and it is the SAME bucket as "the
  // active tab is gone": the field must still take keystrokes — it is the only
  // way to say where to go — so an absent tab reads as an empty id rather than
  // gating every handler.
  // A just-opened tab sits on about:blank, and showing it in the field is a
  // trap: typing appends ("about:blank" + "mail.163.com"), the scheme passes
  // the whitelist untouched, and the navigation dies silently. A fresh tab is
  // an empty field, exactly like a real browser's new-tab page.
  const shownTabUrl = activeTab && activeTab.url !== '' && activeTab.url !== 'about:blank' ? activeTab.url : ''
  const shownUrl = draft.tabId === activeId ? (draft.text ?? shownTabUrl) : shownTabUrl

  const navigateDraft = () => {
    const typed = draft.tabId === activeId ? draft.text?.trim() : undefined
    if (!typed) {
      setDraft({ tabId: activeId, text: null })
      return
    }
    const url = normalizeAddressBarInput(typed)
    // With a tab open the address means "go there"; with none it means "open
    // one and go there" — main mints the tab (it owns the ids), so the action
    // carries no tabId and the chrome keeps showing what was typed until the
    // new tab reports its own URL.
    onAction(activeTab ? { op: 'navigate', tabId: activeTab.id, url } : { op: 'navigate', url })
    setDraft({ tabId: activeId, text: activeTab ? null : typed })
  }

  // ── Address-bar history dropdown (PLAN-browser-pane-ux T3.5) ──
  // Focused + non-empty draft → suggestions from the GLOBAL history (manual
  // navigation only). The dropdown overhangs the webview area, and a
  // WebContentsView paints above all DOM — so its measured height rides the
  // pane-state push and the main-process dock shifts the webview down while
  // it is open.
  const [suggestions, setSuggestions] = useState<MergedSuggestion[]>([])
  // 星标态（PLAN-browser-favorites M2）：当前地址是否已收藏，随导航/切 tab 刷新。
  const [starred, setStarred] = useState(false)
  const [starTick, setStarTick] = useState(0)
  const [selectedIdx, setSelectedIdx] = useState(-1)
  const activeUrl = activeTab?.url ?? ''
  useEffect(() => {
    if (!activeUrl || isFreshTabUrl(activeUrl)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- resets the previous URL's star while this URL's favorite status is fetched below
      setStarred(false)
      return
    }
    let alive = true
    window.electronAPI
      .browserFavoriteHas(normalizeFavoriteUrl(activeUrl))
      .then((has) => {
        if (alive) setStarred(!!has)
      })
      .catch(() => {
        if (alive) setStarred(false)
      })
    return () => {
      alive = false
    }
  }, [activeUrl, starTick])
  const toggleStar = () => {
    const url = normalizeFavoriteUrl(activeUrl)
    if (!url) return
    if (starred) {
      window.electronAPI
        .browserFavoriteRemove(url)
        .then(() => {
          setStarred(false)
          setStarTick((t) => t + 1)
        })
        .catch(() => {})
    } else {
      const title = activeTab?.title || activeUrl
      window.electronAPI
        .browserFavoriteAdd(url, title)
        .then((r) => {
          if (r?.ok) setStarred(true)
          setStarTick((t) => t + 1)
        })
        .catch(() => {})
    }
  }
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const inputWrapRef = useRef<HTMLDivElement | null>(null)
  // The chrome's bottom line (the address row's border-bottom): both floating
  // surfaces measure their overhang past it for the dock's webview shift.
  const addressRowRef = useRef<HTMLDivElement | null>(null)
  const dropdownRef = useRef<HTMLDivElement | null>(null)
  const suggestSeq = useRef(0)
  const lastQueryRef = useRef('')

  // ── Empty state (PLAN-browser-pane-ux T4) ──
  // Zero tabs OR a fresh (never-navigated) about:blank tab — main folds the
  // webview for both (isFreshTabUrl, T4.3), so this DOM is fully visible in
  // each; a navigated tab hands the area to the native view.
  const showEmpty = pane.tabs.length === 0 || !activeTab || isFreshTabUrl(activeTab.url)
  const [recents, setRecents] = useState<HistorySuggestionRow[]>([])
  const [recentsTick, setRecentsTick] = useState(0)
  // 空态收藏区（PLAN-browser-favorites M2）：空收藏整区不渲染——不出现
  // 「去收藏吧」的占位营销文案。
  const [favorites, setFavorites] = useState<Array<{ url: string; title: string | null; createdAt: number; updatedAt: number }>>([])
  const [hoverFav, setHoverFav] = useState<string | null>(null)
  useEffect(() => {
    if (!showEmpty) return
    let alive = true
    window.electronAPI
      .browserHistoryQuery('')
      .then((rows) => {
        if (alive) setRecents((rows ?? []).slice(0, 6))
      })
      .catch(() => {
        /* history is best-effort — the guidance copy still shows */
      })
    window.electronAPI
      .browserFavoriteList()
      .then((rows) => {
        if (alive) setFavorites(rows ?? [])
      })
      .catch(() => {
        /* favorites are best-effort too */
      })
    return () => {
      alive = false
    }
  }, [showEmpty, recentsTick])

  const refreshSuggestions = (text: string, open: boolean) => {
    const query = text.trim()
    lastQueryRef.current = query
    if (!query) {
      setSuggestions([])
      setSelectedIdx(-1)
      setDropdownOpen(false)
      return
    }
    const seq = ++suggestSeq.current
    // 收藏先于历史（PLAN-browser-favorites M2）：两个来源并发查，mergeSuggestions
    // 置顶收藏（去重），历史按原 rank 填满 limit。
    Promise.all([window.electronAPI.browserFavoriteQuery(query, 8).catch(() => []), window.electronAPI.browserHistoryQuery(query).catch(() => [])])
      .then(([favRows, histRows]) => {
        if (seq !== suggestSeq.current) return // a newer draft superseded this
        const ranked = rankHistorySuggestions(query, histRows ?? [], 8)
        const merged = mergeSuggestions(query, favRows ?? [], ranked, 8)
        setSuggestions(merged)
        setSelectedIdx(-1)
        if (open) setDropdownOpen(merged.length > 0)
      })
      .catch(() => {
        /* history is best-effort — the typed text still navigates */
      })
  }

  // 收藏行的删除入口（PLAN-browser-favorites M2 review 补）：下拉行与空态行
  // hover 显形同一个按钮；两个视图各自收敛自己渲染的部分。
  const removeFavoriteUrl = (url: string) => {
    const key = normalizeFavoriteUrl(url)
    if (!key) return
    window.electronAPI
      .browserFavoriteRemove(key)
      .then(() => {
        setStarTick((t) => t + 1)
        setFavorites((rows) => rows.filter((r) => normalizeFavoriteUrl(r.url) !== key))
        refreshSuggestions(lastQueryRef.current, true)
      })
      .catch(() => {
        /* favorites are best-effort — the row stays until reload */
      })
  }

  const closeDropdown = () => {
    setDropdownOpen(false)
    setSelectedIdx(-1)
    setConfirmingClear(false)
  }

  const navigateTo = (url: string) => {
    const target = normalizeAddressBarInput(url)
    onAction(activeTab ? { op: 'navigate', tabId: activeTab.id, url: target } : { op: 'navigate', url: target })
    setDraft({ tabId: activeId, text: null })
  }

  const openSuggestion = (s: MergedSuggestion) => {
    closeDropdown()
    navigateTo(s.url)
  }

  const clearHistory = () => {
    if (!confirmingClear) {
      setConfirmingClear(true)
      return
    }
    setConfirmingClear(false)
    closeDropdown()
    void window.electronAPI.browserHistoryClear?.().catch(() => {})
    setRecentsTick((t) => t + 1) // the empty state's 最近访问 list reads the same table
  }

  // ── Far-left ▾ quick-switcher (2026-11-01 用户裁定「页面页签与文件页签
  // 一致」) ── One dropdown listing every open tab, in open order — reachable
  // no matter where the strip is scrolled (WorkspaceTabStrip's ruling,
  // mirrored here). Picking a row is the very call a chip's click makes:
  // optimistic id + selectTab. The menu portals to body — the strip row clips
  // overflow, and a fixed-positioned portal is immune to that and to any
  // ancestor containing block. Viewport coords are captured at open; a resize
  // closes the menu rather than let it drift.
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const [tabMenuPos, setTabMenuPos] = useState({ top: 0, left: 0 })
  const tabButtonRef = useRef<HTMLButtonElement | null>(null)
  const tabMenuRef = useRef<HTMLDivElement | null>(null)
  const openTabMenu = () => {
    const r = tabButtonRef.current?.getBoundingClientRect()
    setTabMenuPos({ top: (r?.bottom ?? 0) + 4, left: r?.left ?? 0 })
    setTabMenuOpen(true)
  }
  // Open = asked-for AND still meaningful: tabs can close elsewhere (an agent
  // page tool, another window) while the menu sits open. An empty list hides
  // it by derivation — no state churn — and a list that refills shows it again.
  const menuVisible = tabMenuOpen && pane.tabs.length > 0

  // Click-outside / Escape / resize close it — the file strip's ▾ gets these
  // from antd Dropdown; the portaled menu carries its own.
  useEffect(() => {
    if (!menuVisible) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (tabButtonRef.current?.contains(target) || tabMenuRef.current?.contains(target)) return
      setTabMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTabMenuOpen(false)
    }
    const onResize = () => setTabMenuOpen(false)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [menuVisible])

  // ── 窗口大小与缩放（2026-11-28 二刀：底部工具条，参考 ZCode 同款形态）──
  // 面板底部居中的单行常驻工具条：终端类型下拉（手机/平板/桌面/幻灯片）+
  // 宽×高输入框（自定义尺寸，恒可见——ZCode 同款：custom 只是「无预设命中」
  // 的显示态）+ 缩放下拉（自适应 + 固定档）。当前值读 pane 回显（main 是
  // 事实源）。工具条固定高度（PANE_TOOLBAR_HEIGHT）由 dock 从可用区底部预留；
  // 下拉菜单**向上**打开、盖进 webview 区域——打开期间的实测高度经 store
  // 随同一字段追加（关闭归零）。WebContentsView 画在一切 DOM 之上，不预留
  // 就会被盖住。
  const curViewportW = pane.viewportW ?? PANE_DEFAULT_VIEWPORT.w
  const curViewportH = pane.viewportH ?? PANE_DEFAULT_VIEWPORT.h
  const curZoom = pane.zoom ?? null
  const pushDisplay = (patch: { viewportW?: number; viewportH?: number; zoom?: number | null }) => {
    window.electronAPI.browserPaneSetDisplay(patch).catch(() => {
      /* display 写失败不阻塞——控件亮态等下一次回显即可 */
    })
  }
  const activeDevice = paneDeviceOf(curViewportW, curViewportH)
  // 宽/高输入框（ZCode 同款契约）：本地草稿按回显 key 失效——回显一变（应用
  // 成功或别处改了）草稿自动失效，输入框回到权威值。Enter/失焦应用该字段，
  // Esc 还原；非整数或越 [PANE_VIEWPORT_MIN, MAX] = 红框示警且不应用（主进程
  // 的 validViewportDim 用同一区间兜底）。
  const [dimDraft, setDimDraft] = useState<{ key: string; w: string; h: string } | null>(null)
  const dimKey = `${curViewportW}×${curViewportH}`
  const dimWShown = dimDraft && dimDraft.key === dimKey ? dimDraft.w : String(curViewportW)
  const dimHShown = dimDraft && dimDraft.key === dimKey ? dimDraft.h : String(curViewportH)
  const dimInvalid = (v: string): boolean => {
    if (v.trim() === '') return false
    const n = Number(v)
    return !Number.isInteger(n) || n < PANE_VIEWPORT_MIN || n > PANE_VIEWPORT_MAX
  }
  const applyDim = (field: 'w' | 'h') => {
    if (!dimDraft || dimDraft.key !== dimKey) return
    const raw = (field === 'w' ? dimDraft.w : dimDraft.h).trim()
    if (!raw || dimInvalid(raw)) return
    const v = Number(raw)
    const cur = field === 'w' ? curViewportW : curViewportH
    setDimDraft(null)
    if (v === cur) return
    pushDisplay(field === 'w' ? { viewportW: v } : { viewportH: v })
  }
  // 工具条下拉（预设 / 缩放）：同时只开一个。portaled 到 body（fixed 定位，
  // ▾ 页签菜单同款），锚在触发钮**上方**——它的高度走**预留**通道而不是
  // overlay 通道（overlay 是「webview 往下挪」，底部菜单要的是「底部再多留
  // 一段」）。位置在开合那一拍取触发钮矩形，resize 即关（页签菜单同款）。
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false)
  const [zoomMenuOpen, setZoomMenuOpen] = useState(false)
  const deviceBtnRef = useRef<HTMLButtonElement | null>(null)
  const zoomBtnRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuPos, setMenuPos] = useState({ left: 0, bottom: 0 })
  const openMenu = (which: 'device' | 'zoom') => {
    const r = (which === 'device' ? deviceBtnRef : zoomBtnRef).current?.getBoundingClientRect()
    const maxLeft = typeof window !== 'undefined' ? window.innerWidth - PANE_TOOLBAR_MENU_WIDTH - 4 : 0
    setMenuPos({ left: Math.max(0, Math.min(r?.left ?? 0, maxLeft)), bottom: r ? window.innerHeight - r.top + 4 : 0 })
    setDeviceMenuOpen(which === 'device')
    setZoomMenuOpen(which === 'zoom')
  }
  const closeMenus = () => {
    setDeviceMenuOpen(false)
    setZoomMenuOpen(false)
  }
  const toolbarMenuVisible = deviceMenuOpen || zoomMenuOpen
  // 菜单打开 → 实测高度进 store（binding 随 pane 状态推给 dock 追加预留）；
  // 两菜单全关 → 归零。offsetHeight 随菜单内容（行数固定，防御性观测）。
  useEffect(() => {
    const el = toolbarMenuVisible ? menuRef.current : null
    if (!el) {
      useBrowserPaneStore.getState().setPaneToolbarMenuHeight(0)
      return
    }
    const report = () => useBrowserPaneStore.getState().setPaneToolbarMenuHeight(el.offsetHeight)
    report()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [toolbarMenuVisible])
  // 点外 / Esc / resize 关（tabMenu 同款）。
  useEffect(() => {
    if (!toolbarMenuVisible) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (deviceBtnRef.current?.contains(target) || zoomBtnRef.current?.contains(target) || menuRef.current?.contains(target)) return
      closeMenus()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenus()
    }
    const onResize = () => closeMenus()
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
    }
  }, [toolbarMenuVisible])
  // 单行工具条的滚轮横滑 + 两缘渐隐（页签条同款；窄面板放不下时横向滚动）。
  const rowRef = useRef<HTMLDivElement | null>(null)
  const rowFades = useStripFades(rowRef, `${activeDevice}:${String(curZoom)}`)
  useEffect(() => {
    const el = rowRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // Report the open surface's actual height so the dock can make room for it.
  // ONE channel for BOTH floating surfaces (the dock holds a single shift
  // number; two writers would clobber each other whenever one closed after
  // the other opened): whichever dropdown is open reports how far it extends
  // past the chrome's bottom line. The address dropdown hangs from that very
  // row (+4 gap → height + 4, the old formula); the ▾ menu hangs from the
  // strip row, so only the part reaching past the line into the webview area
  // counts. A WebContentsView paints above all DOM — this number is what
  // keeps the menu's lower half visible (PLAN-browser-pane-ux T3.5).
  const tabSignature = pane.tabs.map((t) => `${t.id}:${t.title}`).join('|')
  useEffect(() => {
    const el = dropdownOpen ? dropdownRef.current : menuVisible ? tabMenuRef.current : null
    const row = addressRowRef.current
    if (!el || !row) {
      useBrowserPaneStore.getState().setChromeOverlayHeight(0)
      return
    }
    const report = () =>
      useBrowserPaneStore.getState().setChromeOverlayHeight(Math.max(0, el.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom))
    report()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(report)
    ro.observe(el)
    return () => ro.disconnect()
  }, [dropdownOpen, menuVisible, suggestions, confirmingClear, tabSignature])

  // Click-outside closes the dropdown.
  useEffect(() => {
    if (!dropdownOpen) return
    const onDown = (e: MouseEvent) => {
      if (inputWrapRef.current?.contains(e.target as Node)) return
      closeDropdown()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [dropdownOpen])

  // ── Tab-strip overflow (PLAN-browser-pane-ux T2) ──
  // Tabs shrink to a floor before the strip scrolls (Chrome-style); no arrow
  // buttons (裁定 L5). Heights stay exactly 32/36 — PANE_CHROME_HEIGHT is a
  // pixel contract with the main-process dock.
  const stripRef = useRef<HTMLDivElement | null>(null)
  // Both edges fade while a tab sits beyond them — the visible half of "a mouse
  // can scroll this strip too" (see StripEdgeFades; the file tab strip in the
  // 工作区 pane carries the same affordance, 2026-10-30 用户裁定).
  const fades = useStripFades(stripRef, pane.tabs.map((t) => t.id).join('|') + (activeId ?? ''))

  // 滚轮横滑：竖向滚轮手势换算成横向滚动。passive: false 才能 preventDefault，
  // 否则外层滚动容器（工作台）会跟着滚。
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY === 0 || el.scrollWidth <= el.clientWidth) return
      e.preventDefault()
      el.scrollLeft += e.deltaY
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  // 激活页签自动露出（乐观切换也触发）。手动写 scrollLeft，禁用
  // scrollIntoView —— 它会连滚外层滚动容器（probe-panel-scroll 的老教训）。
  useEffect(() => {
    const el = stripRef.current
    if (!el || !activeId) return
    const tab = el.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(activeId)}"]`)
    if (!tab) return
    const left = tab.offsetLeft
    const right = left + tab.offsetWidth
    if (left < el.scrollLeft) el.scrollLeft = left
    else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth
  }, [activeId, pane.tabs.length])

  return (
    <div
      data-pm-pane
      style={{
        height: '100%',
        // 面板底色统一为白（用户裁定 2026-09-17）：两条 chrome 行本就 #fff，
        // 这里原来是 #f7f8fa，只在折叠态（空态/无页面）露出来。
        background: 'var(--pm-bg)',
        display: 'flex',
        flexDirection: 'column',
      }}
    >
      {/* 滚动条隐藏写不了内联伪元素——组件自带一小段 style（Composer 先例）。 */}
      <style>{`.pm-pane-tabstrip { scrollbar-width: none; } .pm-pane-tabstrip::-webkit-scrollbar { display: none; } .pm-pane-toolbar-row { scrollbar-width: none; } .pm-pane-toolbar-row::-webkit-scrollbar { display: none; } .pm-pane-empty-item:hover { background: var(--pm-separator-faint); } .pm-pane-tab-menu { width: 22px; height: 22px; padding: 0; border: none; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: transparent; color: var(--pm-text-quiet); cursor: pointer; flex: none; } .pm-pane-tab-menu:hover { background: var(--pm-hover); color: var(--pm-graph-ink); } .pm-pane-tab-item { transition: background 0.15s ease, color 0.15s ease; } .pm-pane-tab-item:hover { background: var(--pm-tile-soft) !important; } .pm-pane-toolbar-btn { height: 24px; padding: 0 8px; border: none; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px; background: transparent; color: var(--pm-text-secondary); font-size: 11px; cursor: pointer; flex: none; white-space: nowrap; } .pm-pane-toolbar-btn:hover { background: var(--pm-hover); color: var(--pm-graph-ink); } .pm-pane-menu-item { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; cursor: pointer; } .pm-pane-menu-item:hover { background: var(--pm-tile-soft); }`}</style>
      {/* Tab strip (32px) */}
      <div
        style={{
          height: 32,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '0 6px 0 12px',
          borderBottom: '1px solid var(--pm-separator-faint)',
          background: 'var(--pm-bg)',
          overflow: 'hidden',
        }}
      >
        {/* The ▾ quick-switcher trigger (2026-11-01 用户裁定「与文件页签一致」):
            the WorkspaceTabStrip's far-left affordance. Greyed but 22px-kept
            with nothing open — the row's geometry must not shift when the
            first tab opens (the file strip's ruling, mirrored). */}
        <Tooltip title={t('browserPane.allTabs')}>
          <button
            type="button"
            ref={tabButtonRef}
            className="pm-pane-tab-menu"
            data-pane-tabstrip-menu
            aria-label={t('browserPane.allTabs')}
            onClick={() => {
              if (pane.tabs.length === 0) return
              if (menuVisible) setTabMenuOpen(false)
              else openTabMenu()
            }}
            style={{ opacity: pane.tabs.length === 0 ? 0.35 : 1, cursor: pane.tabs.length === 0 ? 'default' : 'pointer' }}
          >
            <DownOutlined style={{ fontSize: 13 }} />
          </button>
        </Tooltip>
        <div style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex' }}>
          <div
            ref={stripRef}
            className="pm-pane-tabstrip"
            style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0, overflowX: 'auto', overflowY: 'hidden' }}
          >
            {pane.tabs.map((tab) => (
              <div
                key={tab.id}
                data-tab-id={tab.id}
                className="pm-pane-tab-item"
                onClick={() => {
                  if (tab.id === activeId) return
                  setOptimisticActive(tab.id)
                  onAction({ op: 'selectTab', tabId: tab.id })
                }}
                title={tab.title || tab.url}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  maxWidth: 140,
                  minWidth: 64,
                  padding: '3px 8px',
                  borderRadius: 6,
                  fontSize: 11,
                  fontWeight: tab.id === activeId ? 600 : 400,
                  cursor: 'pointer',
                  background: tab.id === activeId ? 'var(--pm-tile-soft)' : 'transparent',
                  boxShadow: tab.id === activeId ? 'var(--pm-shadow-chip)' : 'none',
                  color: tab.id === activeId ? 'var(--pm-text-strong)' : 'var(--pm-text-quiet)',
                  flexShrink: 1,
                  flexBasis: 'auto',
                  overflow: 'hidden',
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{tab.title || tab.url || t('browserPane.newTabPlaceholder')}</span>
                <Tooltip title={t('browserPane.closeTab')} mouseEnterDelay={0.4}>
                  <button
                    type="button"
                    aria-label={t('browserPane.closeTab')}
                    onClick={(e) => {
                      e.stopPropagation()
                      if (tab.id === activeId) setOptimisticActive(null)
                      onAction({ op: 'closeTab', tabId: tab.id })
                    }}
                    className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
                    style={{ flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, borderRadius: 4, color: 'inherit', cursor: 'pointer', opacity: 0.6 }}
                  >
                    <CloseOutlined style={{ fontSize: 11 }} />
                  </button>
                </Tooltip>
              </div>
            ))}
          </div>
          <StripEdgeFades fades={fades} />
        </div>
        <Tooltip title={t('browserPane.newTab')}>
          <button type="button" className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`} style={{ ...ICON_BUTTON }} aria-label={t('browserPane.newTab')} onClick={() => onAction({ op: 'newTab' })}>
            <PlusOutlined style={{ fontSize: 13 }} />
          </button>
        </Tooltip>
      </div>

      {/* Address row (36px) — its bottom IS the chrome line the dock docks
          the webview below; both dropdowns measure their overhang from it. */}
      <div
        ref={addressRowRef}
        style={{
          height: 36,
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          padding: '0 8px',
          borderBottom: '1px solid var(--pm-separator-faint)',
          background: 'var(--pm-bg)',
        }}
      >
        <Tooltip title={t('browserPane.back')}>
          <button type="button" className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`} style={{ ...ICON_BUTTON, opacity: activeTab ? 1 : 0.35 }} aria-label={t('browserPane.back')} onClick={() => activeTab && onAction({ op: 'back', tabId: activeTab.id })}>
            <ArrowLeftOutlined style={{ fontSize: 13 }} />
          </button>
        </Tooltip>
        <Tooltip title={t('browserPane.forward')}>
          <button
            type="button"
            className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
            style={{ ...ICON_BUTTON, opacity: activeTab ? 1 : 0.35 }}
            aria-label={t('browserPane.forward')}
            onClick={() => activeTab && onAction({ op: 'forward', tabId: activeTab.id })}
          >
            <ArrowRightOutlined style={{ fontSize: 13 }} />
          </button>
        </Tooltip>
        {activeUrl && !isFreshTabUrl(activeUrl) && (
          // The favourite star wears --pm-gold-accent — the palette's own
          // "favourite marker" rung. It used to read a ghost token (--pm-accent,
          // never in the sheet) and fell through to a foreign blue that ignored
          // dark mode.
          <Tooltip title={starred ? t('browserPane.favoriteRemove') : t('browserPane.favoriteAdd')}>
            <button
              type="button"
              className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
              style={{ ...ICON_BUTTON, color: starred ? 'var(--pm-gold-accent)' : undefined }}
              aria-label={starred ? t('browserPane.favoriteRemove') : t('browserPane.favoriteAdd')}
              onClick={toggleStar}
            >
              {starred ? <StarFilled style={{ fontSize: 12 }} /> : <StarOutlined style={{ fontSize: 12 }} />}
            </button>
          </Tooltip>
        )}
        <Tooltip title={t('browserPane.reload')}>
          <button
            type="button"
            className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
            style={{ ...ICON_BUTTON, opacity: activeTab ? 1 : 0.35 }}
            aria-label={t('browserPane.reload')}
            onClick={() => activeTab && onAction({ op: 'reload', tabId: activeTab.id })}
          >
            <ReloadOutlined style={{ fontSize: 12 }} />
          </button>
        </Tooltip>
        <div ref={inputWrapRef} style={{ flex: 1, minWidth: 0, position: 'relative', display: 'flex', alignItems: 'center', alignSelf: 'stretch' }}>
          <input
            value={shownUrl}
            placeholder={t('browserPane.addressPlaceholder')}
            onChange={(e) => {
              setDraft({ tabId: activeId, text: e.target.value })
              refreshSuggestions(e.target.value, true)
            }}
            onFocus={(e) => {
              e.currentTarget.select()
              if ((draft.tabId === activeId ? draft.text : null)?.trim()) refreshSuggestions(draft.text ?? '', true)
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' && dropdownOpen && suggestions.length > 0) {
                e.preventDefault()
                setSelectedIdx((i) => (i + 1) % suggestions.length)
                return
              }
              if (e.key === 'ArrowUp' && dropdownOpen && suggestions.length > 0) {
                e.preventDefault()
                setSelectedIdx((i) => (i <= 0 ? suggestions.length - 1 : i - 1))
                return
              }
              if (e.key === 'Enter') {
                if (dropdownOpen && selectedIdx >= 0 && suggestions[selectedIdx]) {
                  openSuggestion(suggestions[selectedIdx])
                  return
                }
                navigateDraft()
                closeDropdown()
                return
              }
              if (e.key === 'Escape') {
                // Esc 先关下拉，再按才清空输入——两段语义（裁定 T3.5）。
                if (dropdownOpen) closeDropdown()
                else setDraft({ tabId: activeId, text: null })
              }
            }}
            onBlur={() => {
              // Suggestion clicks run on mousedown-prevented items, so blur
              // closing immediately is safe; the timeout only covers focus
              // juggling inside the row.
              window.setTimeout(() => {
                if (!inputWrapRef.current?.contains(document.activeElement)) setDropdownOpen(false)
              }, 120)
            }}
            style={{
              flex: 1,
              minWidth: 0,
              height: 24,
              fontSize: 12,
              padding: '0 8px',
              borderRadius: 12,
              border: '1px solid var(--pm-pop-border)',
              outline: 'none',
              color: 'var(--pm-text-strong)',
              background: 'var(--pm-wash-cool)',
            }}
          />
          {dropdownOpen && (
            <div
              ref={dropdownRef}
              style={{
                position: 'absolute',
                top: 'calc(100% + 4px)',
                left: 0,
                right: 0,
                background: 'var(--pm-elevated)',
                border: '1px solid var(--pm-pop-border)',
                borderRadius: 10,
                boxShadow: 'var(--pm-shadow-dropdown)',
                overflow: 'hidden',
                zIndex: 40,
              }}
            >
              <div style={{ maxHeight: 232, overflowY: 'auto' }}>
                {suggestions.map((s, i) => (
                  <div
                    key={s.url}
                    data-pm-fav-row={s.favorite ? '1' : undefined}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => openSuggestion(s)}
                    onMouseEnter={() => setSelectedIdx(i)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      padding: '6px 10px',
                      cursor: 'pointer',
                      background: i === selectedIdx ? 'var(--pm-tile-soft)' : 'transparent',
                    }}
                  >
                    {s.favorite ? (
                      <StarFilled style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-gold-accent)' }} />
                    ) : (
                      <ClockCircleOutlined style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-text-muted)' }} />
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12, color: 'var(--pm-text-strong)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {s.title}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {s.url}
                      </div>
                    </div>
                    {s.favorite && i === selectedIdx && (
                      <div
                        data-pm-fav-del
                        title={t('browserPane.favoriteRemove')}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation()
                          removeFavoriteUrl(s.url)
                        }}
                        style={{ flexShrink: 0, display: 'flex', padding: 2, color: 'var(--pm-text-muted)', cursor: 'pointer' }}
                      >
                        <StarOutlined style={{ fontSize: 12 }} />
                      </div>
                    )}
                  </div>
                ))}
              </div>
              <div
                onClick={clearHistory}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '6px 10px',
                  borderTop: '1px solid var(--pm-separator-faint)',
                  fontSize: 11,
                  color: confirmingClear ? 'var(--pm-graph-ink-live)' : 'var(--pm-text-quiet)',
                  cursor: 'pointer',
                  background: 'var(--pm-wash)',
                }}
              >
                <DeleteOutlined style={{ fontSize: 12 }} />
                {confirmingClear ? t('browserPane.clearHistoryConfirm') : t('browserPane.clearHistory')}
              </div>
            </div>
          )}
        </div>
        <Tooltip title={t('browserPane.openExternal')}>
          <div
            role="button"
            aria-label={t('browserPane.openExternal')}
            style={{ ...ICON_BUTTON, opacity: activeTab?.url ? 1 : 0.35 }}
            onClick={() => activeTab?.url && onAction({ op: 'openExternal', url: activeTab.url })}
          >
            <ExportOutlined style={{ fontSize: 12 }} />
          </div>
        </Tooltip>
      </div>

      {/* 空态（T4）：零页签或未导航的 about:blank 页签——两种状态主进程都把
          webview 折叠了，这块 DOM 才完整可见；历史为空时列表整块隐藏。 */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
        {showEmpty ? (
          <div
            data-pm-empty
            style={{
              flex: 1,
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 18,
              padding: '24px 20px',
              overflowY: 'auto',
            }}
          >
            <div
              style={{
                width: 48,
                height: 48,
                borderRadius: '50%',
                background: 'var(--pm-separator-faint)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                flexShrink: 0,
              }}
            >
              <GlobalOutlined style={{ fontSize: 24, color: 'var(--pm-text-muted)' }} />
            </div>
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--pm-text-strong)' }}>{t('browserPane.emptyTitle')}</div>
              <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', marginTop: 4 }}>{t('browserPane.emptyHint')}</div>
            </div>
            {recents.length > 0 && (
              <div
                data-pm-empty-recents
                style={{
                  width: '100%',
                  maxWidth: 280,
                  // 边框盒，否则 6px 内边距会把卡片整体撑到 292 宽。
                  boxSizing: 'border-box',
                  // 近白浅灰（沿用面板转白前那档底色）：白底上刚好读出一层卡，
                  // 再深就成了灰块——用户裁定 2026-09-17「再浅一些」。
                  background: 'var(--pm-wash-cool)',
                  borderRadius: 10,
                  padding: 6,
                }}
              >
                {favorites.length > 0 && (
                  <>
                    <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', margin: '2px 0 6px 10px' }}>{t('browserPane.favorites')}</div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 8 }} onMouseLeave={() => setHoverFav(null)}>
                      {favorites.slice(0, 4).map((f) => (
                        <div
                          key={f.url}
                          data-pm-empty-item
                          data-pm-fav-row="1"
                          className="pm-pane-empty-item"
                          onClick={() => navigateTo(f.url)}
                          onMouseEnter={() => setHoverFav(f.url)}
                          style={{ padding: '5px 10px', borderRadius: 6, cursor: 'pointer', minWidth: 0 }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <StarFilled style={{ flexShrink: 0, fontSize: 11, color: 'var(--pm-gold-accent)' }} />
                            <div
                              style={{
                                flex: 1,
                                minWidth: 0,
                                fontSize: 12,
                                color: 'var(--pm-text-strong)',
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {f.title || hostLabel(f.url)}
                            </div>
                            {/* 常驻占位 + opacity 显形（.pm-user-tools 惯例）：条件挂载会把
                                ellipsis 标题列压窄再放开——hover 引发布局抖动。 */}
                            <Tooltip title={t('browserPane.favoriteRemove')}>
                              <button
                                type="button"
                                data-pm-fav-del
                                aria-label={t('browserPane.favoriteRemove')}
                                tabIndex={hoverFav === f.url ? 0 : -1}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  removeFavoriteUrl(f.url)
                                }}
                                className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
                                style={{
                                  flexShrink: 0,
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  padding: 2,
                                  borderRadius: 4,
                                  color: 'var(--pm-text-muted)',
                                  cursor: 'pointer',
                                  opacity: hoverFav === f.url ? 1 : 0,
                                  pointerEvents: hoverFav === f.url ? 'auto' : 'none',
                                }}
                              >
                                <StarOutlined style={{ fontSize: 11 }} />
                              </button>
                            </Tooltip>
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                            {hostLabel(f.url)}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
                {/* 11px + 10px 缩进 = 行内文字左沿（6 + 10），标签与列表共一条左边线。 */}
                <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', margin: '2px 0 6px 10px' }}>{t('browserPane.recents')}</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {recents.slice(0, 6).map((r) => (
                    <div
                      key={r.url}
                      data-pm-empty-item
                      className="pm-pane-empty-item"
                      onClick={() => navigateTo(r.url)}
                      style={{ padding: '5px 10px', borderRadius: 6, cursor: 'pointer', minWidth: 0 }}
                    >
                      <div style={{ fontSize: 12, color: 'var(--pm-text-strong)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {r.title || hostLabel(r.url)}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {hostLabel(r.url)}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>

      {/* 底部工具条（2026-11-28 二刀，参考 ZCode 同款形态）：终端类型下拉 +
          宽×高输入框 + 缩放下拉，单行常驻居中。原生 view 画在一切 DOM 之上，
          固定高度（PANE_TOOLBAR_HEIGHT）由 dock 从可用区底部预留；窄面板放不
          下时横向滚动（页签条同款：滚轮横滑 + 两缘渐隐），放得下时 margin
          auto 居中。下拉菜单 portaled 到 body（见文件尾），向上打开。 */}
      <div
        data-pm-pane-toolbar
        style={{
          flexShrink: 0,
          height: PANE_TOOLBAR_HEIGHT,
          boxSizing: 'border-box',
          borderTop: '1px solid var(--pm-separator-faint)',
          background: 'var(--pm-bg)',
          display: 'flex',
        }}
      >
        <div
          ref={rowRef}
          className="pm-pane-toolbar-row"
          style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', overflowX: 'auto', overflowY: 'hidden' }}
        >
          <div style={{ margin: '0 auto', display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0, padding: '0 8px' }}>
            {/* 设备预设：触发钮显示当前命中档（无命中 = 自定义）；菜单向上开。 */}
            <button
              ref={deviceBtnRef}
              type="button"
              className="pm-pane-toolbar-btn"
              data-pm-device-trigger
              title={t('browserPane.devicePresets')}
              onClick={() => (deviceMenuOpen ? closeMenus() : openMenu('device'))}
            >
              <span>{activeDevice === 'custom' ? t('browserPane.deviceCustom') : t(DEVICE_LABEL_KEYS[activeDevice])}</span>
              <DownOutlined style={{ fontSize: 11 }} />
            </button>
            {/* 宽 × 高（自定义尺寸恒可见；Enter/失焦应用、Esc 还原、非法红框）。 */}
            <input
              data-pm-custom-w
              aria-label={t('browserPane.viewportWidth')}
              title={t('browserPane.viewportWidth')}
              value={dimWShown}
              inputMode="numeric"
              spellCheck={false}
              onChange={(e) => setDimDraft({ key: dimKey, w: e.target.value.replace(/[^\d]/g, ''), h: dimHShown })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyDim('w')
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setDimDraft(null)
                  e.currentTarget.blur()
                }
              }}
              onBlur={() => applyDim('w')}
              style={dimInputStyle(dimInvalid(dimWShown))}
            />
            <span aria-hidden="true" style={{ fontSize: 11, color: 'var(--pm-text-muted)', flexShrink: 0 }}>
              ×
            </span>
            <input
              data-pm-custom-h
              aria-label={t('browserPane.viewportHeight')}
              title={t('browserPane.viewportHeight')}
              value={dimHShown}
              inputMode="numeric"
              spellCheck={false}
              onChange={(e) => setDimDraft({ key: dimKey, w: dimWShown, h: e.target.value.replace(/[^\d]/g, '') })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyDim('h')
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setDimDraft(null)
                  e.currentTarget.blur()
                }
              }}
              onBlur={() => applyDim('h')}
              style={dimInputStyle(dimInvalid(dimHShown))}
            />
            {/* 缩放：触发钮显示当前档（自适应 / 百分比）；菜单向上开。 */}
            <button
              ref={zoomBtnRef}
              type="button"
              className="pm-pane-toolbar-btn"
              data-pm-zoom-trigger
              title={t('browserPane.zoomRatio')}
              onClick={() => (zoomMenuOpen ? closeMenus() : openMenu('zoom'))}
            >
              <span>{curZoom === null ? t('browserPane.zoomFit') : `${Math.round(curZoom * 100)}%`}</span>
              <DownOutlined style={{ fontSize: 11 }} />
            </button>
          </div>
          <StripEdgeFades fades={rowFades} />
        </div>
      </div>
      {/* ▾ quick-switcher menu — portaled to body: the strip row clips
          overflow, and a fixed-positioned portal is immune to that and to any
          ancestor containing block. Its open height rides the unified overlay
          channel above (the webview paints above all DOM). Rows wear the same
          active treatment as the chips; picking one is the chip's own call. */}
      {menuVisible &&
        createPortal(
          <div
            ref={tabMenuRef}
            data-pm-tab-menu
            style={{
              position: 'fixed',
              top: tabMenuPos.top,
              left: tabMenuPos.left,
              width: 280,
              maxHeight: 264,
              overflowY: 'auto',
              padding: 4,
              background: 'var(--pm-elevated)',
              border: '1px solid var(--pm-pop-border)',
              borderRadius: 10,
              boxShadow: 'var(--pm-shadow-dropdown)',
              zIndex: 1000,
            }}
          >
            {pane.tabs.map((tab) => {
              const active = tab.id === activeId
              const hasPage = tab.url !== '' && tab.url !== 'about:blank'
              return (
                <div
                  key={tab.id}
                  data-pm-tab-menu-item={tab.id}
                  className="pm-pane-tab-item"
                  title={tab.title || tab.url}
                  onClick={() => {
                    if (!active) {
                      setOptimisticActive(tab.id)
                      onAction({ op: 'selectTab', tabId: tab.id })
                    }
                    setTabMenuOpen(false)
                  }}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    padding: '6px 8px',
                    borderRadius: 6,
                    cursor: 'pointer',
                    // Row-level weight (the chip's own shape): the probe reads
                    // the row, and the title inherits instead of re-stating.
                    fontWeight: active ? 600 : 400,
                    background: active ? 'var(--pm-tile-soft)' : 'transparent',
                  }}
                >
                  <GlobalOutlined style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-text-muted)' }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 12,
                        color: 'var(--pm-text-strong)',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                      }}
                    >
                      {tab.title || tab.url || t('browserPane.newTabPlaceholder')}
                    </div>
                    {hasPage && (
                      <div style={{ fontSize: 11, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {hostLabel(tab.url)}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>,
          document.body,
        )}
      {/* 底部工具条的下拉菜单（设备预设 / 缩放，同时只开一个）——portaled 到
          body：原生 view 画在一切 DOM 之上，菜单向上打开盖进 webview 区域，
          其实测高度走**预留**通道（store.paneToolbarMenuHeight → binding →
          dock），关掉即归零。位置在开合那一拍取触发钮矩形（tabMenu 同款），
          resize 即关。 */}
      {toolbarMenuVisible &&
        createPortal(
          <div
            ref={menuRef}
            data-pm-pane-toolbar-menu
            style={{
              position: 'fixed',
              left: menuPos.left,
              bottom: menuPos.bottom,
              width: PANE_TOOLBAR_MENU_WIDTH,
              padding: 4,
              background: 'var(--pm-elevated)',
              border: '1px solid var(--pm-pop-border)',
              borderRadius: 10,
              boxShadow: 'var(--pm-shadow-dropdown)',
              zIndex: 1000,
            }}
          >
            {deviceMenuOpen ? (
              PANE_DEVICE_PRESETS.map((p) => {
                const on = activeDevice === p.type
                return (
                  <div
                    key={p.type}
                    data-pm-device={p.type}
                    className="pm-pane-menu-item"
                    onClick={() => {
                      closeMenus()
                      pushDisplay({ viewportW: p.w, viewportH: p.h })
                    }}
                  >
                    <span
                      style={{
                        flex: 1,
                        minWidth: 0,
                        fontSize: 12,
                        fontWeight: on ? 600 : 400,
                        color: on ? 'var(--pm-text-strong)' : 'var(--pm-text-secondary)',
                      }}
                    >
                      {t(DEVICE_LABEL_KEYS[p.type])}
                    </span>
                    <span style={{ fontSize: 11, color: 'var(--pm-text-muted)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                      {p.w}×{p.h}
                    </span>
                    {on && <CheckOutlined style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-ink)' }} />}
                  </div>
                )
              })
            ) : (
              <>
                <div
                  data-pm-zoom="fit"
                  className="pm-pane-menu-item"
                  onClick={() => {
                    closeMenus()
                    pushDisplay({ zoom: null })
                  }}
                >
                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontSize: 12,
                      fontWeight: curZoom === null ? 600 : 400,
                      color: curZoom === null ? 'var(--pm-text-strong)' : 'var(--pm-text-secondary)',
                    }}
                  >
                    {t('browserPane.zoomFit')}
                  </span>
                  {curZoom === null && <CheckOutlined style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-ink)' }} />}
                </div>
                {PANE_ZOOM_PRESETS.map((z) => {
                  const on = curZoom === z
                  return (
                    <div
                      key={z}
                      data-pm-zoom={z}
                      className="pm-pane-menu-item"
                      onClick={() => {
                        closeMenus()
                        pushDisplay({ zoom: z })
                      }}
                    >
                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          fontSize: 12,
                          fontWeight: on ? 600 : 400,
                          color: on ? 'var(--pm-text-strong)' : 'var(--pm-text-secondary)',
                        }}
                      >
                        {Math.round(z * 100)}%
                      </span>
                      {on && <CheckOutlined style={{ flexShrink: 0, fontSize: 12, color: 'var(--pm-ink)' }} />}
                    </div>
                  )
                })}
              </>
            )}
          </div>,
          document.body,
        )}
    </div>
  )
}
