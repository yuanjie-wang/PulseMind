// ── notify: the one toast outlet ──
// Before this module there were three toast systems in flight at once —
// `App.useApp()` message in some components, `message.useMessage()` holders in
// the five settings components, and a hand-rolled toastFailure in HtmlPreview
// (plus a fourth static-fallback hybrid in MessageGroup). Consequences: toasts
// with different theming, holders mounted/unmounted with their component, and
// no single place to reason about "did the user see this failure".
//
// Rule now: components call `notify.*` and never own a message holder. The
// App-scoped instance is bound once by <NotifyBridge /> inside <AntdApp> (so
// toasts keep the app's theme); before any binding lands (or outside the
// provider, e.g. early startup) the antd static sink covers it.
//
// The sink plumbing lives in notify-core.ts (pure, vitest-tested); this file
// is the antd-flavored shell plus the failure helpers:
//   notifyFailure(scope, err, userMessage?) — user-initiated action failed:
//     toast AND console.error. The toast is the user's surface, the tagged
//     console line is the trace. Since 2026-12-22 the toast leads with a human
//     sentence (`userMessage`, else the generic notify.operationFailed) and
//     carries the raw error as a trailing detail — it never shows err.message
//     on its own. Pass the specific sentence (`t('notify.saveFailed')` or a
//     section key); the detail is appended for you.
//   reportSilentFailure(scope, err) — background/best-effort work failed:
//     NO toast (by design), but the failure leaves the same tagged console
//     trace instead of `catch(() => {})` erasing it.
import { useEffect } from 'react'
import { App as AntdApp, Button, message as antdStaticMessage } from 'antd'
import { setNotifySink, resolveNotifySink, type NotifyKind, type NotifySink } from './notify-core'

// The failure helpers and their contracts are documented in notify-core.ts
// (kept there so vitest can drive them without antd); re-exported here —
// components import everything toast-shaped from this one module.
export { notifyFailure, reportSilentFailure } from './notify-core'

let staticSink: NotifySink | null = null

function currentSink(): NotifySink {
  const bound = resolveNotifySink()
  if (bound) return bound
  if (!staticSink) {
    staticSink = {
      success: (m) => {
        antdStaticMessage.success(m)
      },
      error: (m) => {
        antdStaticMessage.error(m)
      },
      warning: (m) => {
        antdStaticMessage.warning(m)
      },
      info: (m) => {
        antdStaticMessage.info(m)
      },
    }
  }
  return staticSink
}

export const notify: Record<NotifyKind, (message: string) => void> = {
  success: (m) => currentSink().success(m),
  error: (m) => currentSink().error(m),
  warning: (m) => currentSink().warning(m),
  info: (m) => currentSink().info(m),
}

/** 撤销窗 toast（2026-12-12 Nielsen P0-2，会话软删除）：正文 + 行内动作钮，
 *  点动作即执行回调并收掉 toast。走绑定的 App 级 sink（主题一致）；无 sink
 *  时落 antd 静态通道。时长 6s：撤销窗要给足阅读与点击的时间，又不能赖着
 *  不走。 */
export function notifyUndo(message: string, actionLabel: string, onAction: () => void): void {
  const sink = resolveNotifySink()
  if (sink?.undo) {
    sink.undo(message, actionLabel, onAction)
    return
  }
  const key = `pm-undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  antdStaticMessage.open({
    key,
    duration: 6,
    content: undoContent(message, actionLabel, onAction, () => antdStaticMessage.destroy(key)),
  })
}

/** 共享的正文排版：消息 + 行内 link 钮。bound sink 与静态回落共用同一形态，
 *  两条通道不长两张脸。 */
function undoContent(message: string, actionLabel: string, onAction: () => void, close: () => void): React.ReactNode {
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
      <span>{message}</span>
      <Button
        type="link"
        size="small"
        style={{ padding: 0, height: 'auto' }}
        onClick={() => { close(); onAction() }}
      >
        {actionLabel}
      </Button>
    </span>
  )
}

/** Bind the App-scoped message instance. Renders nothing; mount once inside
 *  <AntdApp> (App.tsx). */
export function NotifyBridge(): null {
  const { message } = AntdApp.useApp()
  useEffect(() => {
    setNotifySink({
      success: (m) => message.success(m),
      error: (m) => message.error(m),
      warning: (m) => message.warning(m),
      info: (m) => message.info(m),
      undo: (m, actionLabel, onAction) => {
        const key = `pm-undo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        message.open({
          key,
          duration: 6,
          content: undoContent(m, actionLabel, onAction, () => message.destroy(key)),
        })
      },
    } satisfies NotifySink)
    return () => setNotifySink(null)
  }, [message])
  return null
}
