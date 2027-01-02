import React from 'react'
import ReactDOM from 'react-dom/client'
import { App as AntdApp } from 'antd'
import App from './App'
import { WebviewTabHost } from './components/browser/WebviewTabHost'

// Lazy: secondary windows (popout / project) share this entry but not the main
// window's boot cost — keep the popout UI out of the main entry chunk.
const PopoutApp = React.lazy(() => import('./popout/PopoutApp').then((m) => ({ default: m.PopoutApp })))
import { parsePopoutParam, parseProjectParam } from './popout/boot'
import { loadAndApplyPopoutSeed } from './popout/seed'
import { projectTabsScopeKey, setTabsScopeKey } from './stores/previewPaneStore'
import { applyThemePreference, installThemeVars, readThemeMirror } from './theme/dom'
import { installMotionSheet } from './theme/motion'
import { installEditableContextMenu } from './utils/editable-context-menu'
import { installScrollbarGutter } from './utils/scrollbar-gutter'
import { setThemeMode } from './theme/mode'
import { resolveThemePreference } from './theme/palette'
import { MESSAGE_CONFIG } from './theme/tokens'

// Theme before React: the CSS variable sheet must exist for the first paint,
// and a dark session must not flash light while settings load over IPC — the
// mirror (written on every apply in AppContent) carries the previous session's
// preference. The mode store is primed from the same resolution so the first
// render already picks the dark markdown class and the dark Prism style;
// AppContent re-applies both with the real settings once they arrive.
installThemeVars()
// The antd motion sheet rides along: it is keyed on stable motion classes, so
// it needs nothing from the theme and simply has to exist before the first
// dialog opens.
installMotionSheet()
// 输入框右键的原生编辑菜单：与 antd 自定义菜单面的协调靠 defaultPrevented
// 门（见模块头注释），早于 React 挂载安装一次即覆盖主窗与 popout/project 窗。
installEditableContextMenu()
// 转写列与浮动输入框的共轴补偿量：全局 thin 滚动条占的布局宽度（量法与
// 消费方见 utils/scrollbar-gutter.ts）。React 挂载前落变量，首帧即对齐。
installScrollbarGutter()
const bootThemePref = readThemeMirror()
if (bootThemePref) {
  const systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches
  applyThemePreference(bootThemePref, systemDark)
  setThemeMode(resolveThemePreference(bootThemePref, systemDark))
}

// Secondary windows (PLAN-conversation-popout): the window loads this same
// entry with ?popout=<convId> (a conversation popout) or ?project=<projectId>
// (an immersive project window) and boots the reduced app. Both ride the same
// root component — the project window is the popout bound to a project instead
// of a fixed conversation. The parse also arms the IS_POPOUT /
// IS_PROJECT_WINDOW flags for the few bindings that branch on them.
const popout = parsePopoutParam()
const project = parseProjectParam()

// 沉浸项目窗口（2027-01-02 user「会话和工作区打开的文件不应该是绑定关系」）：
// 文件面（页签/活动文件）归项目不归会话——挂载前钉住项目级页签作用域，之后
// 新建或切换会话都落在同一个作用域，打开/编辑中的文件保持打开。主窗与会话
// 弹出窗不调用，维持按会话分桶。
if (project) {
  setTabsScopeKey(projectTabsScopeKey(project.projectId))
}

// antd 6 runs CSS-variables mode unconditionally, and App's dev check rejects
// `component={false}` (it wants a DOM node to carry the cssVar class). This
// root App is context-only — the real UI <AntdApp> in App.tsx/PopoutApp
// already renders the .ant-app div with that class — so the classes antd
// passes in rootProps are intentionally dropped and children render through
// a Fragment stand-in: same DOM as component={false}, without the warning.
const PassThrough = ({ children }: { children?: React.ReactNode }) => <>{children}</>

function renderRoot(): void {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      {/* App's body hooks call AntdApp.useApp() (useChatController toasts), but the
          <AntdApp> App renders in its own JSX is a DESCENDANT of those call sites —
          context lookup never sees it. This root provider is the one they resolve;
          PassThrough keeps the DOM byte-identical (Fragment, no wrapper div).
          The toast policy (MESSAGE_CONFIG) sits on every provider for the same
          reason: `useApp()` only ever sees the nearest one. */}
      <AntdApp component={PassThrough} message={MESSAGE_CONFIG}>
        {project ? (
          <React.Suspense fallback={null}>
            <PopoutApp projectId={project.projectId} initialConvId={project.convId} />
          </React.Suspense>
        ) : popout ? (
          <React.Suspense fallback={null}>
            <PopoutApp convId={popout.convId} />
          </React.Suspense>
        ) : (
          <App />
        )}
        <WebviewTabHost />
      </AntdApp>
    </React.StrictMode>,
  )
}

if (popout) {
  // 2026-10-31 裁定「弹出携带侧边窗口的打开状态」：donor 在 popoutOpen 时把
  // 工作台开态 + 预览文件页签交给主进程的内存登记表，这里在 React 挂载之前
  // 取回播种——WorkbenchPane/页签条首帧即复原，useBrowserPaneBinding 的首次
  // pane-state 推送就带正确的 browserActive。窗口本身 show:false 到
  // ready-to-show，这段取种等待用户不可见；取种失败照常渲染（关态启动 =
  // 旧行为）。种子只走这条链，不落任何持久化。
  loadAndApplyPopoutSeed(popout.convId).then(renderRoot)
} else {
  renderRoot()
}
