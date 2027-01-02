// ── 代码索引构建 → 后台任务行（2027-01-02）──
//
// 把 code-index:status 快照归一成悬浮后台任务条的通用行；纯函数、无 React，
// vitest 直测。索引任务是工作区级的，不按会话分桶。
import type { CodeIndexStatus } from '../../../../shared/types/code-index'
import type { CodeIndexTaskRow } from '../../stores/backgroundTasksStore'

export interface RootIndexStatus {
  root: string
  status: CodeIndexStatus
}

/** Last path segment as the task's short title; full root rides as a tooltip. */
export function indexTaskRootLabel(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const slash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const base = slash >= 0 ? trimmed.slice(slash + 1) : trimmed
  return base || root
}

/** Build one row per workspace root that has a live task: scanning builds and
 *  failures. Ready roots produce nothing, even when they carry coverage caveats
 *  (unsupported/oversize/cap) — those are informational and already reported in
 *  code_index query notes; a permanent "partial" pill is just noise. */
export function indexTaskRowsFromStatuses(entries: RootIndexStatus[]): CodeIndexTaskRow[] {
  const rows: CodeIndexTaskRow[] = []
  for (const { root, status } of entries) {
    if (!root || !status) continue
    const label = indexTaskRootLabel(root)
    if (status.state === 'scanning') {
      rows.push({
        root,
        label,
        state: 'scanning',
        scanPhase: status.scanPhase ?? 'walking',
        filesDone: Math.max(0, status.filesDone ?? 0),
        filesTotal: Math.max(0, status.filesTotal ?? 0),
        currentFile: status.currentFile ?? null,
      })
      continue
    }
    if (status.state === 'error') {
      rows.push({ root, label, state: 'error', error: status.error ?? '' })
    }
  }
  return rows
}

/** Running build row (counts toward the strip's spinner count). Error rows
 *  stay visible but do not keep the task count spinning. */
export function isRunningIndexTask(row: CodeIndexTaskRow): boolean {
  return row.state === 'scanning'
}
