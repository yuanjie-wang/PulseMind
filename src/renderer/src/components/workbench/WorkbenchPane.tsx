// ── Right-side workbench (PLAN-workbench) ──
// One docked pane, three tool tabs: 工作区 (file tree + file preview side by
// side — the standalone 文件预览 tab was merged into it, 2026-10-25) /
// 浏览器 (in-app browser) / 工作计划 (plan DAG). Owns the geometry the views
// used to each carry separately: absolute right edge, one shared width with a
// left-edge drag handle, one paddingRight reserve upstream. The browser tab
// reports browserActive=true while it is frontmost so the DOM guest host in
// WebviewTabHost is shown.
//
// 视图模式（PLAN-layout-modes 2026-11-03）：tab 集合按主视图模式走
// （sideTabsFor）——文件/浏览器优先时对话降级为侧栏 tab，其内容由 ChatView
// 构造好经 chatSlot 注入（WorkbenchPane 不反向依赖 ChatView，避免环）。

import React, { useEffect, useRef, useState } from 'react'
import { Tooltip } from 'antd'
import { CloseOutlined } from '@ant-design/icons'
import { WORKBENCH_CARD_MARGIN, clampPaneWidth, PANE_DRAG_HANDLE_WIDTH, type BrowserPaneAction, type BrowserPaneUpdate } from '../../../../shared/browser/pane'
import { IMMERSIVE_CARD_RADIUS } from '../../../../shared/ui/layout-widths'
import { useWorkbenchStore, useWorkbenchWidth, useConversationPrimary, activeTabOf, reconcileActiveTab, sideTabsFor, type WorkbenchTab } from '../../stores/workbenchStore'
import { usePreviewPaneStore, DRAFT_CONVERSATION_KEY } from '../../stores/previewPaneStore'
import { ICON_BTN_CLASS, PRESS_CLASS, PRESS_ROW_CLASS } from '../common/press'
import { COLUMN_DIVIDER_CLASS, COLUMN_DIVIDER_Z_INDEX, columnDividerSeamOffset } from '../common/column-divider'
import { useTranslation } from '../../i18n/useTranslation'
import { MOTION } from '../../theme/tokens'
import type { Plan } from '../../types/agent'

// Lazy tabs: WorkbenchPane mounts on every boot but returns early while closed;
// these three chunks (preview stack / browser chrome / plan graph) are only
// fetched when a tab is actually shown.
const WorkspacePane = React.lazy(() => import('./WorkspacePane').then((m) => ({ default: m.WorkspacePane })))
const BrowserPaneChrome = React.lazy(() => import('../browser/BrowserPaneChrome').then((m) => ({ default: m.BrowserPaneChrome })))
const PlanGraphView = React.lazy(() => import('./PlanGraphView').then((m) => ({ default: m.PlanGraphView })))

const TAB_STRIP_HEIGHT = 32

// ── Dock open/close motion (2026-12-07, user「右侧边窗口弹出、关闭时增加动画」→
// 「和左侧边栏看上去不一样」；2026-12-20 裁定「不要做成宽度收缩，而是平移」) ──
// 左侧边栏的收放是 antd Sider 的宽度 tween（`.ant-layout-sider` 的
// `transition: all ${motionDurationMid}`——theme 把 mid 钉在 MOTION.base
// =0.16s，时序函数取 CSS 缺省 ease），内容逐步露出、对话列同步挤压。右侧
// dock 的面板自身不能用宽度（拖拽手柄、对话列预留、原生 webview inset 三方
// 消费——红线见 AppLayout 的宽度注记），但也不能做成「揭示/裁切」式的宽度
// 收缩观感：面板整块作 transform 平移——从窗口右缘外滑进（translateX(偏移)
// → 0），退出反向滑出，节奏与曲线仍逐值对齐 Sider（0.16s ease）；transform
// 走合成器，比裁切/重排便宜。对话列预留的 tween 由 ChatView 同频补齐——
// 两半合成「右侧一列从窗口边缘滑入、对话列同步让位」。退出用同一时长反向，
// 壳留场播完再卸载；reduced-motion 收拢成瞬时。入场无 fill mode（动画结束
// 即自然样式，聊天动效模块同一规矩）。
// 偏移量挂 `--pm-workbench-offset`：卡片形态的右缘距窗口还有
// WORKBENCH_CARD_MARGIN（5px），只移 100% 会剩一条 5px 边；非卡片形态贴边，
// 100% 即完全出窗。两端都显式写 transform，避免隐式端点回落到 none 时任何
// 浏览器插值差异。
const WORKBENCH_ENTER_CLASS = 'pm-workbench-enter'
const WORKBENCH_EXIT_CLASS = 'pm-workbench-exit'
const WORKBENCH_EXIT_MS = Number.parseFloat(MOTION.base) * 1000 + 60
const WORKBENCH_MOTION_CSS = `
@keyframes pm-workbench-in { from { transform: translateX(var(--pm-workbench-offset, 100%)); } to { transform: translateX(0); } }
@keyframes pm-workbench-out { from { transform: translateX(0); } to { transform: translateX(var(--pm-workbench-offset, 100%)); } }
.${WORKBENCH_ENTER_CLASS} { animation: pm-workbench-in ${MOTION.base} ease; }
.${WORKBENCH_EXIT_CLASS} { animation: pm-workbench-out ${MOTION.base} ease forwards; }
@media (prefers-reduced-motion: reduce) {
  .${WORKBENCH_ENTER_CLASS}, .${WORKBENCH_EXIT_CLASS} { animation: none; }
}
`
let workbenchMotionInjected = false
if (typeof document !== 'undefined' && !workbenchMotionInjected) {
  const el = document.createElement('style')
  el.textContent = WORKBENCH_MOTION_CSS
  document.head.appendChild(el)
  workbenchMotionInjected = true
}

/** Tool-tab chips: hover wash + the eased fade, in a tiny injected sheet —
 *  inline styles can't express :hover, and the inline background needs
 *  !important to lose to the hover rule. fontWeight/boxShadow stay
 *  untransitioned on purpose: they are the activation state, not a wash
 *  (2026-12-05 hand-feel pass 2). */
const WS_TAB_CSS = `
.pm-ws-tab { transition: background 0.15s ease, color 0.15s ease, filter 0.09s ease, opacity 0.09s ease; }
.pm-ws-tab:hover { background: var(--pm-tile-soft) !important; }
@media (prefers-reduced-motion: reduce) {
  .pm-ws-tab { transition: none !important; }
}
`

let wsTabCssInjected = false
if (typeof document !== 'undefined' && !wsTabCssInjected) {
  const el = document.createElement('style')
  el.textContent = WS_TAB_CSS
  document.head.appendChild(el)
  wsTabCssInjected = true
}

interface Props {
  conversationId: string | undefined
  /** Measured chat-column width — the clamp input for the drag handle. */
  chatAreaWidth: number
  /** 卡片形态（2026-11-03 主窗裁定，参考沉浸卡片语言）：面板收成圆角卡——
   *  四周 5px 窗口边距（top/right/bottom 各让 5）、1px separator-faint 全边框
   *  接管旧的 borderLeft、圆角 8 + 裁切 + border-box（clamp 数学不被 +2 打破，
   *  沉浸卡同款）。主窗 App.tsx 与会话弹出窗口 PopoutApp 都传（2026-11-04
   *  用户裁定两窗统一）；缺省 false = 项目沉浸窗口的贴边 dock 几何逐字节
   *  不变。主窗侧 ChatView 的
   *  对话卡 reserve 已按「卡边距 + 列间 gap」加宽，原生浏览器 view 的对位由
   *  ChatView 经 useBrowserPaneBinding 携带的 WORKBENCH_CARD_*_INSET 承担。 */
  card?: boolean
  plan: Plan | null
  onPlanJump?: (msgId: string) => void
  /** Node click → the host opens the node's linked sub-agent session (or
   *  falls back to the msgId jump itself). */
  onOpenPlanNode?: (nodeId: string) => void
  /** Which nodes open something (cursor + tooltip affordance). */
  canOpenNode?: (nodeId: string) => boolean
  /** Open the node's delivered report file (PLAN-plan-exchange 表达面). */
  onOpenNodeReport?: (nodeId: string) => void
  /** The node whose sub-agent session is open in the drill-in — PlanGraphView
   *  highlights its card. Null = no drill-in, or the session belongs to no
   *  node. */
  highlightPlanNodeId?: string | null
  browserPane: BrowserPaneUpdate
  onBrowserAction: (action: BrowserPaneAction) => void
  /** While the browser tab is frontmost, width drags must reach the
   *  main process so the pane width persists and zoom re-stamps. */
  onBrowserWidth: (width: number) => void
  /** 对话 tab 的内容（视图模式 ≠ chat 时由 ChatView 注入的 ChatBody 节点）。
   *  chat-primary 的侧栏集合没有对话 tab，永远不渲染它。 */
  chatSlot?: React.ReactNode
}

export function WorkbenchPane({
  conversationId,
  chatAreaWidth,
  card,
  plan,
  onPlanJump = () => {},
  onOpenPlanNode,
  canOpenNode,
  onOpenNodeReport,
  highlightPlanNodeId,
  browserPane,
  onBrowserAction,
  onBrowserWidth,
  chatSlot,
}: Props): React.ReactElement {
  const { t } = useTranslation()
  const key = conversationId ?? DRAFT_CONVERSATION_KEY
  // 宽度是会话标量（2026-11-12 二次裁定「切 tab 不改宽」）：拖拽是唯一的写
  // 路径，切 tab 只换 body 不换几何；跨会话互不串（2026-11-12 首条裁定）。
  const width = useWorkbenchWidth(key)
  // The persisted width predates every window it renders into (a drag under
  // one monitor survives onto a smaller one; this instance also predates the
  // 2026-10-06 zoom fix, whose 3× CSS viewport stored an 1854px drag) — the
  // drag clamp is not enough, every consumption of the stored value clamps.
  const effWidth = clampPaneWidth(width, chatAreaWidth)
  // 视图模式：side tab 集合与 tab 调和都跟着 primary 走（次级窗口恒
  // 'chat'）。A remembered tab naming a removed tab (the one-day
  // deliverables aggregate, or 'files' before its merge into 工作区) — or one
  // that IS the primary itself — would otherwise render a pane body with no
  // view; reconcileActiveTab falls back per mode.
  const primary = useConversationPrimary(key)
  const activeTab = useWorkbenchStore((s) => reconcileActiveTab(primary, activeTabOf(s, key)))
  const setWidth = useWorkbenchStore((s) => s.setWidth)
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab)
  const setOpen = useWorkbenchStore((s) => s.setOpen)
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; lastSent: number } | null>(null)
  const [paneDragging, setPaneDragging] = useState(false)
  // This conversation's pane state; a conversation with no entry is closed.
  const open = useWorkbenchStore((s) => s.openByConversation[key] ?? false)
  // Close animation hold: the shell stays mounted (pointer-transparent) for
  // the exit slide, then unmounts. `open` re-mounts immediately. The flip is
  // the render-adjust pattern (React-blessed, same as SubAgentSessionView's
  // window reset) — the only effect here is the exit timer, whose setState
  // fires in the callback, not in the body.
  const [holdClosed, setHoldClosed] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (open && !wasOpen) {
    setWasOpen(true)
    setHoldClosed(false)
  }
  if (!open && wasOpen) {
    setWasOpen(false)
    setHoldClosed(true)
  }
  useEffect(() => {
    if (!holdClosed) return
    const t = window.setTimeout(() => setHoldClosed(false), WORKBENCH_EXIT_MS)
    return () => window.clearTimeout(t)
  }, [holdClosed])
  const mounted = open || holdClosed
  const leaving = !open && holdClosed
  const fileTabs = usePreviewPaneStore((s) => s.tabsByConversation[key]?.length ?? 0)
  const settled = plan ? plan.nodes.filter((n) => n.status !== 'pending').length : 0
  const total = plan?.nodes.length ?? 0

  if (!mounted) return <></>

  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    drag.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: effWidth, lastSent: 0 }
    e.currentTarget.setPointerCapture(e.pointerId)
    setPaneDragging(true)
  }
  const onDragMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    if (!d || e.pointerId !== d.pointerId) return
    // A canceled or silently-decaptured drag (pointercancel fires no
    // pointerup) leaves drag.current set — from then on a plain HOVER over
    // the handle would keep resizing. No button held = the drag is over.
    if (e.buttons === 0) {
      drag.current = null
      setPaneDragging(false)
      return
    }
    const next = clampPaneWidth(d.startWidth + (d.startX - e.clientX), chatAreaWidth)
    const now = Date.now()
    if (now - d.lastSent > 40) {
      d.lastSent = now
      setWidth(key, next)
      if (activeTab === 'browser') onBrowserWidth(next)
    }
  }
  const onDragEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    // 异指针的 pointerup（第二根手指、拖拽中落下的鼠标键）不能终止活拖拽
    // ——只有发起拖拽的那根指针能（review_20261008 低7；move 臂已有同守卫）。
    if (drag.current && e.pointerId !== drag.current.pointerId) return
    drag.current = null
    setPaneDragging(false)
  }

  // Tab set follows the view mode (= 全集减去主视图自己); badges attach per id
  // — the open-file count rides 工作区's badge now that the preview lives there.
  const labels: Record<WorkbenchTab, string> = { workspace: t('workbench.tabWorkspace'), browser: t('workbench.tabBrowser'), plan: t('workbench.tabPlan'), chat: t('workbench.tabChat') }
  const badges: Partial<Record<WorkbenchTab, string>> = {
    workspace: fileTabs > 0 ? String(fileTabs) : undefined,
    browser: browserPane.tabs.length > 0 ? String(browserPane.tabs.length) : undefined,
    plan: total > 0 ? `${settled}/${total}` : undefined,
  }
  const tabs: Array<{ id: WorkbenchTab; label: string; badge?: string }> = sideTabsFor(primary).map((id) => ({
    id,
    label: labels[id],
    badge: badges[id],
  }))

  return (
    <div
      className={leaving ? WORKBENCH_EXIT_CLASS : WORKBENCH_ENTER_CLASS}
      style={{
        position: 'absolute',
        pointerEvents: leaving ? 'none' : undefined,
        top: card ? WORKBENCH_CARD_MARGIN : 0,
        right: card ? WORKBENCH_CARD_MARGIN : 0,
        bottom: card ? WORKBENCH_CARD_MARGIN : 0,
        width: effWidth,
        // 滑出窗口右缘的起点：卡片形态要连同右缘留白一起移出，非卡片贴边 100% 即可。
        ['--pm-workbench-offset' as string]: card ? `calc(100% + ${WORKBENCH_CARD_MARGIN}px)` : '100%',
        background: 'var(--pm-bg)',
        ...(card
          ? {
              boxSizing: 'border-box',
              border: '1px solid var(--pm-separator-faint)',
              borderRadius: IMMERSIVE_CARD_RADIUS,
              // 圆角裁切交给下面包裹内容的子层：根保持 overflow visible，
              // 左侧拖拽手柄才能跨出卡缘落在与主交互区之间的缝上。
            }
          : { borderLeft: '1px solid var(--pm-pop-border)' }),
        display: 'flex',
        flexDirection: 'column',
        // 根绝不要加 zIndex（2026-12-20，侧栏浏览器空白实锤）：非 auto 的 z
        // 会把面板封成独立层叠上下文，把内部的地址栏下拉(40)/菜单(1000) 全部
        // 封在 30 以内，同时整块压住渲染根层的 WebviewTabHost(5)——webview
        // guest 活着、截图正常，用户眼前却只有面板底色。不加 z 时面板根以
        // auto 参与根上下文：host(5) 盖住面板底色的空白区，下拉(40)/菜单
        // (1000) 又盖过 host，三层自然有序（钉子见 browser-occlusion.test）。
      }}
    >
      {/* Drag handle on the seam between the chat area and this pane
          (2026-12-20: centered in the gutter between the main card and the
          pane instead of wholly inside the pane). z-index 20:
          above the root-level WebviewTabHost (5) so the webview never blocks
          the seam, below the pane's dropdown (40) / menus (1000). The shared
          class paints a blue guide line on hover / while dragging. */}
      <div
        data-pm-pane-drag-handle
        data-dragging={paneDragging ? 'true' : undefined}
        className={COLUMN_DIVIDER_CLASS}
        onPointerDown={onDragStart}
        onPointerMove={onDragMove}
        onPointerUp={onDragEnd}
        onPointerCancel={onDragEnd}
        style={{
          position: 'absolute',
          left: -columnDividerSeamOffset(PANE_DRAG_HANDLE_WIDTH, card ? WORKBENCH_CARD_MARGIN : 0),
          top: 0,
          bottom: 0,
          width: PANE_DRAG_HANDLE_WIDTH,
          cursor: 'col-resize',
          zIndex: COLUMN_DIVIDER_Z_INDEX,
          background: 'transparent',
        }}
      />

      {/* Card content wrapper: owns the rounded-corner clip so the root can
          stay overflow-visible for the seam-straddling drag handle above. */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
          borderRadius: card ? IMMERSIVE_CARD_RADIUS : undefined,
          overflow: card ? 'hidden' : undefined,
        }}
      >
        {/* Tool-tab strip (32px) */}
        <div
          style={{
            height: TAB_STRIP_HEIGHT,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            padding: '0 6px 0 12px',
            borderBottom: '1px solid var(--pm-separator-faint)',
            background: 'var(--pm-bg)',
          }}
        >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, overflow: 'hidden' }}>
          {tabs.map((tab) => {
            const active = tab.id === activeTab
            return (
              <div
                key={tab.id}
                className={`pm-ws-tab ${PRESS_ROW_CLASS}`}
                onClick={() => !active && setActiveTab(key, tab.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (!active) setActiveTab(key, tab.id)
                  }
                }}
                tabIndex={0}
                role="button"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '3px 10px',
                  borderRadius: 6,
                  fontSize: 12,
                  fontWeight: active ? 600 : 400,
                  cursor: 'pointer',
                  background: active ? 'var(--pm-tile-soft)' : 'transparent',
                  boxShadow: active ? 'var(--pm-shadow-chip)' : 'none',
                  color: active ? 'var(--pm-text-strong)' : 'var(--pm-text-quiet)',
                  flexShrink: 0,
                }}
              >
                <span>{tab.label}</span>
                {tab.badge && (
                  <span
                    style={{
                      fontSize: 11,
                      lineHeight: '15px',
                      padding: '0 5px',
                      borderRadius: 999,
                      color: '#fff',
                      background: tab.id === 'plan' ? 'var(--pm-link)' : 'var(--pm-badge-muted)',
                    }}
                  >
                    {tab.badge}
                  </span>
                )}
              </div>
            )
          })}
        </div>
        <Tooltip title={t('workbench.collapse')}>
          <button
            type="button"
            onClick={() => setOpen(key, false)}
            aria-label={t('workbench.collapse')}
            className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
            style={{
              width: 22,
              height: 22,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: 6,
              color: 'var(--pm-text-quiet)',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <CloseOutlined style={{ fontSize: 13 }} />
          </button>
        </Tooltip>
      </div>

      {/* Active tool view */}
      <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <React.Suspense fallback={null}>
          {activeTab === 'workspace' && <WorkspacePane conversationId={conversationId} />}
          {activeTab === 'browser' && <BrowserPaneChrome pane={browserPane} onAction={onBrowserAction} />}
          {activeTab === 'plan' && (
            <PlanGraphView
              plan={plan}
              onJumpToStep={onPlanJump}
              onOpenPlanNode={onOpenPlanNode}
              canOpenNode={canOpenNode}
              onOpenNodeReport={onOpenNodeReport}
              highlightNodeId={highlightPlanNodeId}
            />
          )}
        </React.Suspense>
        {/* 视图模式的对话 tab：内容 = ChatView 注入的 ChatBody 节点（浮动
            Composer 锚 WorkbenchPane 根的 absolute 盒，几何与主卡同构）。 */}
        {activeTab === 'chat' && chatSlot}
        </div>
      </div>
    </div>
  )
}
