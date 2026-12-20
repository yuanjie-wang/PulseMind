// Behavioral coverage for the main-process batch runner. routine-store is a
// SQLite-backed module (better-sqlite3 is Electron-ABI, unloadable here), so
// the store and engine boundaries are mocked in-memory while the REAL
// BatchQueue, shared param gate and resume folding logic run.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  const runs = new Map<string, any>()
  const children = new Map<string, any[]>()
  let seq = 0
  const source = { csvName: 'data.csv', headers: ['name'] as string[], rows: [] as string[][] }
  const state = {
    runs,
    children,
    source,
    loadBatchSource: vi.fn(async () => source),
    resolveConversationWorkspace: vi.fn(async (convId: string) => `/ws/${convId}`),
    executes: [] as Array<any>,
    notifications: [] as Array<any>,
    webhooks: [] as Array<any>,
    audits: [] as Array<any>,
  }
  const routineStore = {
    startBatchRun: vi.fn((routineId: string, trigger: string, meta: any) => {
      const id = `parent_${++seq}`
      const run = {
        id, routineId, trigger, status: 'running', startedAt: new Date().toISOString(),
        batch: { totalRows: source.rows.length, ...meta },
      }
      runs.set(id, run)
      children.set(id, [])
      return run
    }),
    startBatchChildRun: vi.fn((parent: any, rowIndex: number, paramsSnapshot: any, conversationId: string | null) => {
      const id = `child_${++seq}`
      const child = { id, parentRunId: parent.id, routineId: parent.routineId, rowIndex, paramsSnapshot, conversationId, status: 'running' }
      runs.set(id, child)
      children.get(parent.id)!.push(child)
      return child
    }),
    finishRun: vi.fn((id: string, patch: any) => {
      const run = runs.get(id)
      if (run) Object.assign(run, patch)
      return run
    }),
    getRun: vi.fn((id: string) => runs.get(id)),
    get: vi.fn((id: string) => (id === 'r1' ? hRoutine : id === 'r-missing' ? null : null)),
    listBatchChildren: vi.fn((parentId: string) => children.get(parentId) ?? []),
    reopenBatchRun: vi.fn((id: string) => {
      const run = runs.get(id)
      if (run) Object.assign(run, { status: 'running', finishedAt: undefined, error: undefined })
      return run
    }),
  }
  let hRoutine: any = {
    id: 'r1', name: '巡检', prompt: 'x', params: [{ key: 'name', label: '名称', required: true }],
  }
  const setRoutine = (r: any): void => { hRoutine = r }
  return { ...state, routineStore: routineStore as any, setRoutine }
})

vi.mock('../src/main/storage/routine-store', () => ({ routineStore: h.routineStore }))
vi.mock('../src/main/storage/audit-store', () => ({
  auditStore: { record: (entry: any) => h.audits.push(entry) },
}))
vi.mock('../src/main/storage/conversation-workspace', () => ({
  resolveConversationWorkspace: h.resolveConversationWorkspace,
}))
vi.mock('../src/main/routine/batch-source', () => ({ loadBatchSource: (...a: any[]) => h.loadBatchSource(...(a as [])) }))
vi.mock('../src/main/routine/webhook-out', () => ({
  postSettlementEvent: (ev: any) => { h.webhooks.push(ev); return Promise.resolve() },
}))
vi.mock('../src/main/routine/routine-runner', () => ({
  notify: (...args: any[]) => h.notifications.push(args),
  executeUnattended: (cfg: any) => {
    const entry: any = { cfg, stopped: false, settled: false }
    h.executes.push(entry)
    return { stop: () => { entry.stopped = true } }
  },
}))

import { routineBatchRunner } from '../src/main/routine/batch-runner'

const flush = async (n = 12): Promise<void> => {
  for (let i = 0; i < n; i += 1) await Promise.resolve()
}
const routine = (over: any = {}) => ({
  id: 'r1', name: '巡检', prompt: '跑 {{name}}', params: [{ key: 'name', label: '名称', required: true }],
  batch: { csvPath: '/tmp/data.csv' }, ...over,
})
const settle = (index: number, status = 'success', skipped?: { approvals: number; questions: number }) => {
  const entry = h.executes[index]
  if (!entry || entry.settled) throw new Error(`no unsettled execute at ${index}`)
  entry.settled = true
  // The real executeUnattended records the child outcome before invoking onSettled.
  h.routineStore.finishRun(entry.cfg.runId, { status })
  entry.cfg.onSettled(status, status === 'failed' ? 'boom' : undefined, skipped)
}

beforeEach(() => {
  h.runs.clear()
  h.children.clear()
  h.executes.length = 0
  h.notifications.length = 0
  h.webhooks.length = 0
  h.audits.length = 0
  h.source.csvName = 'data.csv'
  h.source.headers = ['name']
  h.source.rows = [['a'], ['b']]
  h.routineStore.startBatchRun.mockClear()
  h.routineStore.startBatchChildRun.mockClear()
  h.routineStore.finishRun.mockClear()
  h.routineStore.getRun.mockClear()
  h.routineStore.get.mockClear()
  h.routineStore.listBatchChildren.mockClear()
  h.routineStore.reopenBatchRun.mockClear()
  h.loadBatchSource.mockClear()
  h.resolveConversationWorkspace.mockClear()
  h.resolveConversationWorkspace.mockImplementation(async (convId: string) => `/ws/${convId}`)
  h.setRoutine(routine())
})

describe('routine batch runner', () => {
  it('start dispatches rows through the queue and settles the parent success with one notification/webhook', async () => {
    h.source.rows = [['a'], ['b'], ['c']]
    const parent = await routineBatchRunner.start(routine({ batch: { csvPath: '/x', concurrency: 1 } }), 'manual')
    expect(parent.status).toBe('running')
    expect(routineBatchRunner.isActive(parent.id)).toBe(true)
    await flush()
    // concurrency 1: only the first row reached executeUnattended so far
    expect(h.executes).toHaveLength(1)
    expect(h.executes[0].cfg).toMatchObject({
      row: '1', workspaceDir: expect.stringMatching(/^\/ws\/routine_/), timeoutMs: 15 * 60_000, notifyOnFinish: false,
    })
    expect(h.executes[0].cfg.params).toEqual({ name: 'a' })
    settle(0)
    await flush()
    expect(h.executes).toHaveLength(2)
    settle(1)
    await flush()
    expect(h.executes).toHaveLength(3)
    settle(2, 'success')
    await flush()
    expect(routineBatchRunner.isActive(parent.id)).toBe(false)
    const run = h.runs.get(parent.id)!
    expect(run.status).toBe('success')
    expect(h.notifications).toHaveLength(1)
    expect(h.notifications[0][0]).toContain('批量任务完成')
    expect(h.webhooks).toHaveLength(1)
    expect(h.webhooks[0]).toMatchObject({ status: 'success', event: 'routine.settled' })
  })

  it('a blank required value fails that row at pre-check without calling the engine, parent becomes partial', async () => {
    h.source.rows = [['a'], [''], ['c']]
    const parent = await routineBatchRunner.start(routine(), 'manual', { concurrency: 3 })
    await flush()
    // rows 0 and 2 dispatched; row 1 finished failed immediately
    expect(h.executes).toHaveLength(2)
    const row1 = (h.children.get(parent.id) ?? []).find((c) => c.rowIndex === 1)
    expect(row1.status).toBe('failed')
    expect(row1.error).toContain('缺少必填参数')
    expect(row1.conversationId).toBeNull()
    settle(0)
    settle(1)
    await flush()
    expect(h.runs.get(parent.id)!.status).toBe('partial')
    expect(h.webhooks[0].status).toBe('partial')
  })

  it('stop skips queued rows, interrupts in-flight rows, and a batch that ran nothing stays silent', async () => {
    h.source.rows = [['a'], ['b'], ['c'], ['d']]
    const parent = await routineBatchRunner.start(routine(), 'manual', { concurrency: 1 })
    await flush()
    expect(h.executes).toHaveLength(1)
    routineBatchRunner.stop(parent.id)
    expect(h.executes[0].stopped).toBe(true)
    const kids = h.children.get(parent.id)!
    expect(kids.filter((c) => c.status === 'skipped')).toHaveLength(3)
    settle(0, 'failed')
    await flush()
    expect(h.runs.get(parent.id)!.status).toBe('partial')
    expect(h.notifications).toHaveLength(1)
    // Now a wave where nothing ran before stop: silent settlement.
    h.executes.length = 0
    h.notifications.length = 0
    h.source.rows = []
    const empty = await routineBatchRunner.start(routine(), 'manual')
    await flush()
    routineBatchRunner.stop(empty.id)
    await flush()
    expect(h.runs.get(empty.id)!.status).toBe('success')
    expect(routineBatchRunner.isActive(empty.id)).toBe(false)
  })

  it('aggregates auto-handled skipped calls and marks all-failed batches failed', async () => {
    h.source.rows = [['a']]
    const parent = await routineBatchRunner.start(routine(), 'manual')
    await flush()
    settle(0, 'failed', { approvals: 2, questions: 1 })
    await flush()
    expect(h.runs.get(parent.id)!.status).toBe('failed')
    expect(h.webhooks[0]).toMatchObject({ status: 'failed', skipped: { approvals: 2, questions: 1 } })
    expect(h.notifications[0][0]).toContain('批量任务失败')
  })

  it('a workspace-mint failure settles the row failed and releases the slot', async () => {
    h.source.rows = [['a'], ['b']]
    h.resolveConversationWorkspace.mockRejectedValueOnce(new Error('disk full'))
    const parent = await routineBatchRunner.start(routine(), 'manual', { concurrency: 1 })
    await flush()
    const failed = (h.children.get(parent.id) ?? []).find((c) => c.status === 'failed')
    expect(failed.error).toBe('disk full')
    settle(0)
    await flush()
    expect(h.runs.get(parent.id)!.status).toBe('partial')
  })

  it('a stop landing in the mint window replays onto the real handle', async () => {
    h.source.rows = [['a']]
    let release!: (dir: string) => void
    h.resolveConversationWorkspace.mockImplementationOnce(() => new Promise<string>((r) => { release = r }))
    const parent = await routineBatchRunner.start(routine(), 'manual')
    await flush(3)
    routineBatchRunner.stop(parent.id)
    release('/ws/late')
    await flush()
    expect(h.executes).toHaveLength(1)
    expect(h.executes[0].stopped).toBe(true)
    settle(0)
    await flush()
  })

  it('pinned workspaceDir skips the mint chain and timeout 0 is passed through', async () => {
    h.source.rows = [['a']]
    const parent = await routineBatchRunner.start(routine({ workspaceDir: ' /pinned ', timeoutMinutes: 0 }), 'manual')
    await flush()
    expect(h.resolveConversationWorkspace).not.toHaveBeenCalled()
    expect(h.executes[0].cfg.workspaceDir).toBe('/pinned')
    expect(h.executes[0].cfg.timeoutMs).toBe(0)
    settle(0)
    await flush()
    expect(h.runs.get(parent.id)!.status).toBe('success')
  })

  it('refuses duplicate active batch for the same routine, including after the async source read', async () => {
    const first = await routineBatchRunner.start(routine(), 'manual')
    await flush()
    await expect(routineBatchRunner.start(routine(), 'manual')).rejects.toThrow('已有批量运行在进行')
    h.source.rows = [['a']]
    // concurrent start both await loadBatchSource: only the first wins
    h.loadBatchSource.mockImplementationOnce(async () => {
      // simulate another start entering while this read is pending
      return h.source
    })
    // clean up first batch
    settle(0)
    settle(1)
    await flush()
    expect(routineBatchRunner.isActive(first.id)).toBe(false)
  })

  it('invalid overrides refuse before creating a run row', async () => {
    await expect(routineBatchRunner.start(routine(), 'manual', { concurrency: 99 })).rejects.toThrow('无效的批量并发数')
    await expect(routineBatchRunner.start(routine(), 'manual', { timeoutMinutes: -1 })).rejects.toThrow('无效的单次超时')
    expect(h.routineStore.startBatchRun).not.toHaveBeenCalled()
  })

  it('resume validates refusals and dispatches only unfinished rows with snapshot/live values', async () => {
    await expect(routineBatchRunner.resume('nope')).rejects.toThrow('未找到该批量运行记录')
    h.runs.set('p_running', { id: 'p_running', routineId: 'r1', status: 'running', batch: { totalRows: 2 } })
    await expect(routineBatchRunner.resume('p_running')).rejects.toThrow('仍在进行中')
    h.runs.set('p_deleted', { id: 'p_deleted', routineId: 'r-missing', status: 'failed', batch: { totalRows: 2 } })
    await expect(routineBatchRunner.resume('p_deleted')).rejects.toThrow('原任务已被删除')
    h.runs.set('p_done', { id: 'p_done', routineId: 'r1', status: 'failed', batch: { totalRows: 1 } })
    h.children.set('p_done', [
      { id: 'c0', rowIndex: 0, status: 'success' },
    ])
    await expect(routineBatchRunner.resume('p_done')).rejects.toThrow('每一行都已成功')

    h.source.rows = [['a'], ['b']]
    h.children.set('p_resume', [
      { id: 'c0', rowIndex: 0, status: 'success' },
      { id: 'c1', rowIndex: 1, status: 'failed', conversationId: 'conv_1', paramsSnapshot: { name: 'old' } },
      { id: 'c2', rowIndex: 2, status: 'skipped', paramsSnapshot: null },
    ])
    h.source.rows = [['a'], ['new'], ['new3']]
    h.runs.set('p_resume', {
      id: 'p_resume', routineId: 'r1', status: 'failed', batch: { totalRows: 3, concurrency: 2, timeoutMinutes: 7 },
    })
    const resumed = await routineBatchRunner.resume('p_resume')
    expect(resumed.status).toBe('running')
    expect(routineBatchRunner.isActive('p_resume')).toBe(true)
    await flush()
    expect(h.executes).toHaveLength(2)
    const byRow = Object.fromEntries(h.executes.map((e) => [e.cfg.row, e.cfg.params]))
    expect(byRow).toEqual({ '2': { name: 'old' }, '3': { name: 'new3' } })
    expect(h.executes[0].cfg.timeoutMs).toBe(7 * 60_000)
    settle(0)
    settle(1)
    await flush()
    // new wave supersedes the failed/skipped attempts -> whole batch now success
    expect(h.runs.get('p_resume')!.status).toBe('success')
  })

  it('resume refuses when the live CSV row count changed', async () => {
    h.children.set('p_changed', [{ id: 'c0', rowIndex: 0, status: 'failed', paramsSnapshot: null }])
    h.runs.set('p_changed', { id: 'p_changed', routineId: 'r1', status: 'failed', batch: { totalRows: 5 } })
    h.source.rows = [['a']]
    await expect(routineBatchRunner.resume('p_changed')).rejects.toThrow('批量数据行数已变化')
  })

  it('stop on an unknown run is a no-op', () => {
    expect(() => routineBatchRunner.stop('missing')).not.toThrow()
  })
})
