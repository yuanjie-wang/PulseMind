// ── 停止 for a running routine run — one transport per shape ──
// A batch parent is stopped through its pool (queued rows settle 已跳过,
// in-flight rows are interrupted); a single run through the runner's own
// handle (the row settles 失败 · 用户停止). Both land in main; the caller owns
// the confirm dialog and the refresh afterwards, because what needs
// re-reading differs per surface (the workspace refetches runs, the batch pane
// its items, the landing page the recent-runs list).

import type { RoutineRun } from '../../../../shared/types/routine'

/** The confirm copy for stopping `run` — shared so the two surfaces cannot
 *  drift into describing different consequences for the same click. Takes the
 *  caller's `t` (the copy lives in the routineWorkspace namespace). */
export function stopRunConfirm(run: RoutineRun, t: (path: string) => string): { title: string; content: string } {
  return run.batch
    ? { title: t('routineWorkspace.stopBatchTitle'), content: t('routineWorkspace.stopBatchContent') }
    : { title: t('routineWorkspace.stopRunTitle'), content: t('routineWorkspace.stopRunContent') }
}

/** One IPC per shape. A refusal (the run settled between the poll and the
 *  click, a stale row) rejects — callers surface it rather than pretend. */
export async function stopRoutineRun(run: RoutineRun): Promise<void> {
  if (run.batch) await window.electronAPI.routineBatchStop(run.id)
  else await window.electronAPI.routineRunStop(run.id)
}
