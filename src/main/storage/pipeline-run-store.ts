// PLAN-workflow-engine：pipeline_runs / pipeline_stage_runs 的读写面。
// RoutineCenter 的运行记录（3s 轮询 PIPELINE_RUNS）读这里；pipeline-engine
// 在实例/阶段边界写这里。

import type { PipelineRun, PipelineRunStatus, PipelineStageRun } from '../../shared/workflow/types'
import { getDb } from './database'

interface PipelineRunRow {
  id: string
  workflow_id: string
  workflow_name: string
  objective: string | null
  baseline_commit: string | null
  plan_path: string | null
  workspace_dir: string | null
  status: string
  trigger: string | null
  batch_id: string | null
  current_node: string | null
  started_at: string
  finished_at: string | null
  error: string | null
  inputs_json: string | null
  conclusion: string | null
}

interface PipelineStageRow {
  id: string
  run_id: string
  node_id: string
  verdict: string | null
  continues: number
  conversation_id: string | null
  started_at: string
  finished_at: string | null
  error: string | null
  artifacts_json: string | null
  summary: string | null
}

function rowToRun(r: PipelineRunRow): PipelineRun {
  let inputs: Record<string, string> | undefined
  try {
    const parsed = r.inputs_json ? (JSON.parse(r.inputs_json) as unknown) : undefined
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') out[k] = v
      }
      if (Object.keys(out).length > 0) inputs = out
    }
  } catch {
    /* keep undefined */
  }
  return {
    id: r.id,
    workflowId: r.workflow_id,
    workflowName: r.workflow_name,
    objective: r.objective ?? '',
    ...(r.baseline_commit ? { baselineCommit: r.baseline_commit } : {}),
    ...(r.plan_path ? { planPath: r.plan_path } : {}),
    workspaceDir: r.workspace_dir ?? '',
    ...(r.conclusion ? { conclusion: r.conclusion } : {}),
    status: r.status as PipelineRunStatus,
    ...(r.trigger === 'manual' || r.trigger === 'schedule' ? { trigger: r.trigger } : {}),
    ...(r.batch_id ? { batchId: r.batch_id } : {}),
    ...(r.current_node ? { currentNode: r.current_node } : {}),
    ...(inputs ? { inputs } : {}),
    startedAt: r.started_at,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(r.error ? { error: r.error } : {}),
  }
}

function rowToStage(r: PipelineStageRow): PipelineStageRun {
  let artifacts: string[] | undefined
  try {
    const parsed = r.artifacts_json ? (JSON.parse(r.artifacts_json) as unknown) : undefined
    if (Array.isArray(parsed)) artifacts = parsed.filter((a): a is string => typeof a === 'string')
  } catch {
    /* keep undefined */
  }
  return {
    id: r.id,
    runId: r.run_id,
    nodeId: r.node_id,
    ...(r.verdict ? { verdict: r.verdict } : {}),
    ...(r.summary ? { summary: r.summary } : {}),
    continues: r.continues,
    ...(r.conversation_id ? { conversationId: r.conversation_id } : {}),
    startedAt: r.started_at,
    ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(artifacts ? { artifacts } : {}),
  }
}

export const pipelineRunStore = {
  createRun(run: Omit<PipelineRun, 'id'> & { id: string }): PipelineRun {
    getDb()
      .prepare(
        `INSERT INTO pipeline_runs (id, workflow_id, workflow_name, objective, baseline_commit, plan_path, workspace_dir, status, trigger, batch_id, current_node, started_at, inputs_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.workflowId,
        run.workflowName,
        run.objective || null,
        run.baselineCommit ?? null,
        run.planPath ?? null,
        run.workspaceDir ?? null,
        run.status,
        run.trigger ?? null,
        run.batchId ?? null,
        run.currentNode ?? null,
        run.startedAt,
        run.inputs && Object.keys(run.inputs).length > 0 ? JSON.stringify(run.inputs) : null,
      )
    return run
  },

  updateRun(id: string, patch: Partial<Pick<PipelineRun, 'status' | 'currentNode' | 'finishedAt' | 'error' | 'baselineCommit' | 'workspaceDir' | 'conclusion'>>): void {
    getDb()
      .prepare(
        `UPDATE pipeline_runs SET
           status = COALESCE(?, status),
           current_node = COALESCE(?, current_node),
           finished_at = COALESCE(?, finished_at),
           error = COALESCE(?, error),
           baseline_commit = COALESCE(?, baseline_commit),
           workspace_dir = COALESCE(?, workspace_dir),
           conclusion = COALESCE(?, conclusion)
         WHERE id = ?`,
      )
      .run(patch.status ?? null, patch.currentNode ?? null, patch.finishedAt ?? null, patch.error ?? null, patch.baselineCommit ?? null, patch.workspaceDir ?? null, patch.conclusion ?? null, id)
  },

  getRun(id: string): PipelineRun | null {
    const row = getDb().prepare('SELECT * FROM pipeline_runs WHERE id = ?').get(id) as PipelineRunRow | undefined
    return row ? rowToRun(row) : null
  },

  /** 启动恢复（user 2026-11-15 实测踩坑）：应用重启后，上一进程遗留的
   *  running 行是**孤儿**——FIFO 队列/停止钩子/3s 轮询全部随进程消失，
   *  没人再把它们结算，行就永远挂在 running（本次实测：git 启动门挂住 +
   *  用户重启，行在 running 停了 9 小时）。启动时全部落为 failed，错误
   *  文案如实说「应用重启，运行中断」。
   *  只动 running：success/failed 是终态，恢复不改写历史。 */
  failStaleRunning(reason: string): number {
    const res = getDb()
      .prepare(
        `UPDATE pipeline_runs
         SET status = 'failed', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, ?)
         WHERE status = 'running'`,
      )
      .run(new Date().toISOString(), reason)
    return res.changes
  },

  /** 运行记录列表（RoutineCenter 3s 轮询）：行 = plan 实例，展开 = 节点行。
   *  2026-12-12（Nielsen 审查）：每条批次子行带上整批进度——时间线只取 50 行
   *  窗口，渲染端自己数会少算大批次；这里按全表 GROUP BY batch_id 一次算好。 */
  listRuns(limit = 50): PipelineRun[] {
    const rows = getDb().prepare('SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT ?').all(limit) as PipelineRunRow[]
    const runs = rows.map(rowToRun)
    const batchIds = [...new Set(runs.map((r) => r.batchId).filter((b): b is string => Boolean(b)))]
    if (batchIds.length === 0) return runs
    try {
      const placeholders = batchIds.map(() => '?').join(', ')
      const progressRows = getDb()
        .prepare(
          `SELECT batch_id,
             COUNT(*) AS total,
             SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
             SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
           FROM pipeline_runs WHERE batch_id IN (${placeholders}) GROUP BY batch_id`,
        )
        .all(...batchIds) as Array<{ batch_id: string; total: number; running: number; success: number; failed: number }>
      const byBatch = new Map(
        progressRows.map((p) => [p.batch_id, { total: p.total, running: p.running, success: p.success, failed: p.failed }]),
      )
      for (const run of runs) {
        if (!run.batchId) continue
        const progress = byBatch.get(run.batchId)
        if (progress) run.batchProgress = progress
      }
    } catch (err) {
      // 进度是展示面：查询失败不该拖垮整张运行列表（行本身照常返回）。
      console.warn('[pipeline-run-store] batch progress query failed:', err)
    }
    return runs
  },

  /** 定时触发的 overlap 门：该工作流是否还有 running 实例（decideScheduleFire
   *  的 hasRunningRun 输入，routine-scheduler 同款语义）。 */
  hasRunningForWorkflow(workflowId: string): boolean {
    const row = getDb()
      .prepare("SELECT 1 FROM pipeline_runs WHERE workflow_id = ? AND status = 'running' LIMIT 1")
      .get(workflowId)
    return row != null
  },

  startStage(stage: Omit<PipelineStageRun, 'id'> & { id: string }): void {
    getDb()
      .prepare(
        `INSERT INTO pipeline_stage_runs (id, run_id, node_id, continues, conversation_id, started_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(stage.id, stage.runId, stage.nodeId, stage.continues, stage.conversationId ?? null, stage.startedAt)
  },

  finishStage(id: string, patch: { verdict?: string; conversationId?: string; finishedAt: string; error?: string; artifacts?: string[]; summary?: string }): void {
    getDb()
      .prepare(
        `UPDATE pipeline_stage_runs SET
           verdict = COALESCE(?, verdict),
           conversation_id = COALESCE(?, conversation_id),
           finished_at = ?,
           error = COALESCE(?, error),
           artifacts_json = COALESCE(?, artifacts_json),
           summary = COALESCE(?, summary)
         WHERE id = ?`,
      )
      .run(
        patch.verdict ?? null,
        patch.conversationId ?? null,
        patch.finishedAt,
        patch.error ?? null,
        patch.artifacts ? JSON.stringify(patch.artifacts) : null,
        patch.summary ?? null,
        id,
      )
  },

  /** 一次实例的全部节点行（展开面），按开始时间正序。 */
  listStagesOf(runId: string): PipelineStageRun[] {
    const rows = getDb().prepare('SELECT * FROM pipeline_stage_runs WHERE run_id = ? ORDER BY started_at').all(runId) as PipelineStageRow[]
    return rows.map(rowToStage)
  },
}
