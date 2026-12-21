// ── Browser pane binding (A-M5) ──
// The chat view's side of the pane contract: pushes "what is on screen"
// (view kind + conversation + measured chat width + DOM slot) so BrowserService
// can show/hide the guest host. ChatView stays mounted while other views are
// active (display:none), so the view-kind effect is what hides the pane on
// panel switches and restores it on return.
//
// Live pane state and the measured chat width live in
// stores/browserPaneStore (zustand) — deliberately not in React state here:
// this hook must stay free of refs and of setState-in-effect patterns the
// react-hooks rules flag.
//
// 沉浸窗口（2026-10-31 三面板裁定）：右卡有自己的三面板（对话/浏览器/工作计划），
// 浏览器面板在前的判定是 secondaryLayoutStore.rightPanel（不是 workbench 的
// activeTab）。viewKind 恒 'chat'（页签 scope 永远挂在当前会话上，切走面板只是
// 隐藏 guest host，页签不死）。

import { useCallback, useEffect, type RefObject } from 'react'
import { useNavigationStore } from '../stores/navigationStore'
import { useBrowserPaneStore } from '../stores/browserPaneStore'
import { useSecondaryLayoutStore } from '../stores/secondaryLayoutStore'
import { useWorkbenchStore, useConversationPrimary, activeTabOf } from '../stores/workbenchStore'
import { DRAFT_CONVERSATION_KEY } from '../stores/previewPaneStore'
import { IS_PROJECT_WINDOW } from '../popout/boot'
import { clampPaneWidth, type BrowserPaneAction } from '../../../shared/browser/pane'
import { notifyFailure } from '../utils/notify'

/** The pane-action/pushWidth pair without the push effect — the immersive
 *  browser panel (ImmersivePanels) needs the same gestures the ChatView-bound
 *  binding returns, but must NOT run a second what-is-on-screen push. */
export function useBrowserPaneActions() {
  const pushWidth = useCallback((width: number, areaWidth: number) => {
    void window.electronAPI.browserPaneSetWidth(clampPaneWidth(width, areaWidth))
  }, [])

  const action = useCallback((a: BrowserPaneAction) => {
    window.electronAPI.browserPaneAction(a as unknown as Record<string, unknown>).catch((err) => {
      // 失败要看得见（2026-12-12 Nielsen 审查 P1）：坏域名回车后界面毫无反应，
      // 用户分不清没网/域名错/被拦。toast 走统一出口，console 留痕由它负责。
      notifyFailure('browser-pane.action', err)
    })
  }, [])

  return { pushWidth, action }
}

export function useBrowserPaneBinding(
  conversationId: string | undefined,
  /** The chat root element, measured for pane clamping. Owned by the caller
   *  (created with useRef there and passed to ref=) — this hook only reads
   *  it inside effects. */
  rootRef: RefObject<HTMLDivElement | null>,
) {
  const viewKind = useNavigationStore((s) => s.view.kind)
  const chatAreaWidth = useBrowserPaneStore((s) => s.chatAreaWidth)
  // PLAN-workbench W3: the guest host only shows while the workbench's
  // browser tab is frontmost; other tabs hide it, tabs stay alive. Pane state
  // is per conversation, so the flag read is this conversation's own.
  // 沉浸窗口读右卡面板态（订阅对其它窗口无害——selector 结果只在项目分支用）。
  const rightPanel = useSecondaryLayoutStore((s) => s.rightPanel)
  const rightCollapsed = useSecondaryLayoutStore((s) => s.rightCollapsed)
  const wbPaneKey = conversationId ?? DRAFT_CONVERSATION_KEY
  const workbenchOpen = useWorkbenchStore((s) => s.openByConversation[wbPaneKey] ?? false)
  const workbenchTab = useWorkbenchStore((s) => activeTabOf(s, wbPaneKey))
  // 视图模式（PLAN-layout-modes）：浏览器主视图时浏览器恒在前（它就是主卡），
  // 侧栏集合里没有浏览器 tab，workbenchTab 判定不适用。
  const primary = useConversationPrimary(wbPaneKey)
  const browserPrimary = primary === 'browser'
  const browserActive = browserPrimary || (workbenchOpen && workbenchTab === 'browser')
  // DOM 槽位（BrowserPaneChrome 实测）：持久 WebviewTabHost 的定位源。
  const webviewSlot = useBrowserPaneStore((s) => s.webviewSlot)

  // Measure the chat column — main clamps the pane against it (min 320,
  // max = chatArea − 320). Observer callback reports through the external
  // store, so no React setState is involved.
  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth
      if (w > 0) useBrowserPaneStore.getState().setChatAreaWidth(w)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [rootRef])

  // What-is-on-screen push: hide on non-chat views, re-bind on conversation
  // switch, and report whether the browser tab is frontmost (W3). Runs again
  // whenever any input changes (view switch back to chat included) — this is
  // the hide/restore path, not an unmount cleanup.
  useEffect(() => {
    if (IS_PROJECT_WINDOW) {
      // 沉浸分支（2026-10-31）：右卡三面板，浏览器在前才显示 guest host；
      // 页签 scope 恒挂当前会话（切面板/切会话都只是重 bind）。
      void window.electronAPI.browserPaneSetState({
        viewKind: 'chat',
        conversationId: conversationId ?? null,
        chatAreaWidth,
        browserActive: !rightCollapsed && rightPanel === 'browser',
        ...(webviewSlot ? { webviewSlot } : {}),
      })
      return
    }
    void window.electronAPI.browserPaneSetState({
      viewKind,
      conversationId: viewKind === 'chat' ? (conversationId ?? null) : null,
      chatAreaWidth,
      browserActive: viewKind === 'chat' ? browserActive : false,
      ...(webviewSlot ? { webviewSlot } : {}),
    })
  }, [viewKind, conversationId, chatAreaWidth, browserActive, webviewSlot, rightPanel, rightCollapsed])

  const { pushWidth, action } = useBrowserPaneActions()

  return { chatAreaWidth, pushWidth, action }
}
