// ── 工作区索引状态轮询（2027-01-02）──
//
// 原先挂在页面工作区页签条的 IndexStatusBadge 里；索引构建现在是一种后台
// 任务，轮询提到 ChatView 层（后台任务条挂载前就转起来），并把结果写进
// backgroundTasksStore 的全局 indexTasks 切片——不同会话、不同工作区形态
// 共用一个悬浮面。扫描中 500ms 快轮询，其余 4s 慢轮询（TTL 重扫与
// code_index 自愈起扫都接得上）。不新增 IPC，只消费既有 code-index:status。
import { useEffect } from 'react'
import { indexTaskRowsFromStatuses, type RootIndexStatus } from '../components/chat/code-index-task-model'
import { useBackgroundTasksStore } from '../stores/backgroundTasksStore'

const SCAN_POLL_MS = 500
const IDLE_POLL_MS = 4000

export function useCodeIndexTaskPolling(roots: string[]): void {
  const rootsKey = roots.join('\u0000')
  useEffect(() => {
    const list = rootsKey ? rootsKey.split('\u0000') : []
    const store = useBackgroundTasksStore.getState()
    if (list.length === 0) {
      store.setIndexTasks([])
      return
    }
    // Switching workspace roots: drop the previous workspace's rows so the
    // strip never shows another project's build while the first poll is in
    // flight.
    store.setIndexTasks([])
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = (): void => {
      const api = window.electronAPI
      if (!api || typeof api.codeIndexStatus !== 'function') return
      void Promise.all(
        list.map((r) =>
          api
            .codeIndexStatus(r)
            .then((status) => ({ root: r, status }) as RootIndexStatus)
            .catch(() => null),
        ),
      ).then((res) => {
        if (cancelled) return
        const ok = res.filter((e): e is RootIndexStatus => e != null && e.status != null)
        useBackgroundTasksStore.getState().setIndexTasks(indexTaskRowsFromStatuses(ok))
        timer = setTimeout(poll, ok.some((e) => e.status.state === 'scanning') ? SCAN_POLL_MS : IDLE_POLL_MS)
      })
    }
    poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [rootsKey])
}
