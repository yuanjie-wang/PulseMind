// ── Retiring the built-in daily brief (2026-12-22) ──
// The brief shipped in the morning as a task the app seeded for every data
// directory (`builtin: 'daily-brief'`, off by default) and was retired the
// same afternoon — user「还是不太行，把【一句话创建】【每日简报】都去掉吧」.
// A data directory that launched that build still holds what the seeding left:
// the task file, its run rows with their transcripts, and a `briefSeeded`
// flag (harmless; the store no longer reads it). This sweep runs at startup
// where the seeding used to — before the scheduler's first tick, so a brief
// the user had switched on cannot fire once more on the way out.
//
// It deletes ONLY tasks carrying the app's own marker; a task the user created
// never has it. The three steps are the delete button's (routine.handler's
// ROUTINE_DELETE): remove the file, clear the run history with its
// conversations, resync the trigger door. A data directory that never saw
// that build has nothing to sweep and pays one directory read.

import { routineStore } from '../storage/routine-store'
import { routineRunHistory } from './routine-run-history'
import { taskTriggerManager } from '../task/task-triggers'

/** Remove every seeded brief task. Returns how many were removed; never
 *  throws at startup — a failure is logged and retried on the next launch. */
export async function retireSeededBrief(): Promise<number> {
  let removed = 0
  try {
    const seeded = routineStore.list().filter((routine) => routine.builtin === 'daily-brief')
    for (const routine of seeded) {
      routineStore.remove(routine.id)
      await routineRunHistory.clearRoutine(routine.id, true).catch((err: unknown) => {
        console.warn('[Brief] run-history cleanup failed (rows may remain until next retention):', err instanceof Error ? err.message : err)
      })
      console.log(`[Brief] removed the retired daily brief task (${routine.id})`)
      removed += 1
    }
    if (seeded.length > 0) taskTriggerManager.sync()
  } catch (err) {
    console.warn('[Brief] retirement sweep failed (will retry at next launch):', err instanceof Error ? err.message : err)
  }
  return removed
}
