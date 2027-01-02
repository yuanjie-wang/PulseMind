/**
 * Foreground exec → background promotion registry (PLAN-background-tasks A).
 *
 * A running FOREGROUND exec parks its turn on the process's exit; the 「转入
 * 后台」 button needs the one handle that can end that park early without
 * killing the process. Both exec dispatch sites register here:
 *  - the auto path (execSkillCommand, executors/domain-tools.ts) — its span
 *    promise resolves with 'promoted' and the executor settles the tool result
 *    with the background envelope (backgroundPid=N);
 *  - the approve-released path (execution-flow.ts approveTool) — the handler
 *    settles the block inline, because that path has no promise to resolve.
 *
 * DOM-free pure state: the agent graph runs in BOTH processes (G28), and the
 * registry is per-engine-process module state keyed by tool_use id — an id is
 * registered once (span claim) and unregistered exactly once (exit / error /
 * promote), so a stale entry can never double-settle a call.
 *
 * 自动转后台（2027-01-01，加速三刀 A「5 秒规则」）：armAutoBackground 按 id
 * 挂一个到点 promote 的定时器——长命令不再卡死回合，5 秒后回合带「已转后台」
 * 结算继续，退出通知走既有 [[background-notice]] 唤醒链。自然退出/手动转入
 * 后台都会摘掉定时器（unregister / promote 双入口清），到点时条目已不在 =
 * 已结算，promoteForegroundExec 无害返回 false。
 */

export interface ForegroundExecHandle {
  /** The per-command processId the terminal bus broadcasts under. */
  processId: string
  /** End the foreground park: stop consuming terminal events for this call and
   *  let the registered site settle it as a background process instead.
   *  'user' = the 转入后台 button; 'auto' = the 5-second auto-background timer. */
  promote: (reason?: 'user' | 'auto') => void
}

const foregroundExecs = new Map<string, ForegroundExecHandle>()
const autoBackgroundTimers = new Map<string, ReturnType<typeof setTimeout>>()

export function registerForegroundExec(toolUseId: string, handle: ForegroundExecHandle): void {
  foregroundExecs.set(toolUseId, handle)
}

export function unregisterForegroundExec(toolUseId: string): void {
  foregroundExecs.delete(toolUseId)
  const timer = autoBackgroundTimers.get(toolUseId)
  if (timer !== undefined) { clearTimeout(timer); autoBackgroundTimers.delete(toolUseId) }
}

/** 自动转后台（加速三刀 A）：为在飞前台命令挂 delayMs 的到点 promote 定时器。
 *  到点时命令已自然退出/已被手动转后台 → promoteForegroundExec 无害 false；
 *  仍在跑 → promote 闭包以 reason='auto' 结算，note 措辞区分于手动。 */
export function armAutoBackground(toolUseId: string, delayMs: number): void {
  if (autoBackgroundTimers.has(toolUseId)) return
  const t = setTimeout(() => {
    autoBackgroundTimers.delete(toolUseId)
    promoteForegroundExec(toolUseId, 'auto')
  }, delayMs)
  autoBackgroundTimers.set(toolUseId, t)
}

/** Promote a running foreground exec to background. Returns false when the id
 *  is unknown (never ran, already exited, already promoted) — the caller turns
 *  that into a user-visible error toast, not silence. */
export function promoteForegroundExec(toolUseId: string, reason: 'user' | 'auto' = 'user'): boolean {
  const entry = foregroundExecs.get(toolUseId)
  if (!entry) return false
  foregroundExecs.delete(toolUseId)
  const timer = autoBackgroundTimers.get(toolUseId)
  if (timer !== undefined) { clearTimeout(timer); autoBackgroundTimers.delete(toolUseId) }
  entry.promote(reason)
  return true
}
