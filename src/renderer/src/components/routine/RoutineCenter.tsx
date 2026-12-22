// ── 任务中心（P3 混排，user 2026-11-08 裁定「单列混排，不用区分是哪一种」）──
// routine 与 workflow 的卡片**同壳混排**（无 kind 徽标），按名称排序；右侧
// UnifiedRunsSidebar 是两类运行记录的统一时间线。新建入口 = 向导
// （TaskWizardPage，kind 在向导第一步选）；推荐模板保留（→ 向导 kind=routine）。
// 编辑分叉：routine 走 view.routineEditing（既有参数），workflow 走
// view.workflowEditing——见 navigation/types。
//
// 存储双轨不动：两个 store 的列表在本页组装成一个网格；运行记录的归并/展开/
// 停止都在 UnifiedRunsSidebar 内。

import React, { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Button, Dropdown, Switch, Tooltip } from 'antd'
import { ClockCircleOutlined, CopyOutlined, DatabaseOutlined, EditOutlined, EllipsisOutlined, ExportOutlined, ImportOutlined, PlayCircleOutlined, PlusOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { useNavigationStore } from '../../stores/navigationStore'
import { WORKFLOW_TASKS_UI } from '../../feature-flags'
import { checkCron } from '../../../../shared/schedule/cron'
import { describeCron } from '../../utils/schedule-text'
import { RoutineWorkspace } from './RoutineWorkspace'
import { ColleaguesSection } from './ColleaguesSection'
import { useRoutineRunNow } from './RoutineRunModal'
import { useRoutineBatchRun } from './BatchRunModal'
import { WorkflowBatchModal } from './WorkflowBatchModal'
import { useWorkflowRun } from './WorkflowRunModal'
import { UnifiedRunsSidebar } from './UnifiedRunsSidebar'
import { ShareImportModal } from './ShareImportModal'
import { ROUTINE_TEMPLATES, routineScheduleLabel } from './routine-templates'
import { WORKFLOW_TEMPLATE_ENTRIES } from './workflow-templates'
import { copyName, duplicateTriggers } from './task-copy'
import { discardAssistConversation } from '../form-assist/session-lifecycle'
import { formAssistConversationId } from '../form-assist/form-assist'
import { ROUTINE_ASSIST_SPEC } from './routine-assist'
import { EmptyState } from '../common/EmptyState'
import { LoadErrorState } from '../common/LoadErrorState'
import { Skeleton, SkeletonBar } from '../common/Skeleton'
import { RADIUS } from '../../theme/tokens'
import type { Routine, RoutineRun } from '../../../../shared/types/routine'
import type { WorkflowDefinition } from '../../../../shared/workflow/types'
import type { SharePreviewItem } from '../../../../shared/share/types'

/** Past this many ms a run no longer counts as 「过去 24 小时」 on a colleague card. */
const COLLEAGUE_RUN_WINDOW_MS = 24 * 60 * 60 * 1000
/** Runs fetched for that window — one IPC round trip, filtered in place. */
const COLLEAGUE_RUN_FETCH_LIMIT = 200

export interface RoutineCenterProps {
  /** Deep link (e.g. the welcome page's routine card): open the run-history
   *  workspace for this routine instead of the card grid. */
  runHistoryOf?: string
}

/** Page styles. `.routine-card` / `.routine-template` keep their treatment —
 *  now worn by BOTH kinds (P3 混排同壳). */
const CENTER_STYLES = `
  .routine-card { transition: box-shadow 0.2s, border-color 0.2s; cursor: pointer; min-width: 0; }
  .routine-card:hover { box-shadow: var(--pm-shadow-soft); border-color: var(--pm-border); }
  /* 卡片可 Tab（2026-12-07）：div 卡此前 Tab 键够不到；focus-visible 才画环，
     鼠标点击不留痕。 */
  .routine-card:focus-visible { outline: 2px solid var(--pm-link); outline-offset: 2px; }
  .routine-pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 6px; background: var(--pm-fill); color: var(--pm-text-secondary); font-size: 11px; line-height: 18px; white-space: nowrap; }
  .routine-template { display: flex; flex-direction: column; align-items: stretch; gap: 4px;
    text-align: left; font: inherit; color: inherit; background: var(--pm-elevated); cursor: pointer;
    border: 1px solid var(--pm-border-hairline); border-radius: 12px; padding: 12px 14px;
    transition: box-shadow 0.2s, border-color 0.2s; }
  .routine-template:hover { box-shadow: var(--pm-shadow-soft); border-color: var(--pm-border); }
  .routine-new-card { display: flex; align-items: center; justify-content: center; gap: 8px;
    min-height: 72px; font: inherit; font-size: 14px; color: var(--pm-text-quiet); background: transparent; cursor: pointer;
    border: 1px dashed var(--pm-dash-border); border-radius: 12px; padding: 14px 16px;
    transition: border-color 0.2s, color 0.2s; }
  .routine-new-card:hover { border-color: var(--pm-text-secondary); color: var(--pm-row-ink); }
`

const TEMPLATE_GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(240px, 1fr))', gap: 12 } as const
/** 任务卡栅格——真卡与首载骨架共用同一份，数据落地时列宽不变。 */
const CARD_GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 12 } as const

/** 执行计划标签（user 2026-11-09：标签只留「执行计划」「批量数据」两个）：
 *  有效 cron 且启用 → 「下次运行：<时刻>」；否则「手动执行」。
 *  `scheduled` 同时决定卡片出不出启用开关——没设定时计划就没有可开关的东西。
 *  停用的定时任务按「手动执行」展示：它此刻确实不会自动跑，停用状态由开关
 *  自身（关）表达，不必再占一个标签。 */
function planOf(t: (path: string, values?: Record<string, string | number>) => string, enabled: boolean, cron?: string): { scheduled: boolean; planText: string } {
  const expr = cron?.trim() ?? ''
  if (!expr || !checkCron(expr).valid) return { scheduled: false, planText: t('routineCenter.planManual') }
  return { scheduled: true, planText: enabled ? t('routineCenter.planNext', { when: describeCron(expr) ?? expr }) : t('routineCenter.planManual') }
}

/** One head per section. */
function SectionHead({ title, note, action }: { title: string; note?: string; action?: React.ReactNode }): React.ReactElement {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12, minHeight: 32, flexShrink: 0 }}>
      <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--pm-text-strong)' }}>{title}</span>
      {note && <span style={{ fontSize: 12, color: 'var(--pm-text-muted)' }}>{note}</span>}
      <span style={{ flex: 1 }} />
      {action}
    </div>
  )
}

function RoutineCenter({ runHistoryOf }: RoutineCenterProps): React.ReactElement {
  const { t, locale } = useTranslation()
  const { modal, message } = AntdApp.useApp()
  const navigate = useNavigationStore((s) => s.navigate)
  const [routines, setRoutines] = useState<Routine[]>([])
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([])
  /** False until the first list round-trip settles. `[]` before that is a
   *  LOADING state, not an empty one — without this flag the page flashed
   *  「还没有任务」on every entry for the length of the IPC (2026-12-07). */
  const [loaded, setLoaded] = useState(false)
  /** 首载失败（2026-12-22）：与「已落定且为空」分开渲染——列表读不进来时页面
   *  不该写「还没有任务」。 */
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null)
  /** Non-null = the run workspace is open for this task (three-pane mode). */
  const [historyOfId, setHistoryOfId] = useState<string | null>(runHistoryOf ?? null)
  /** A specific run to preselect on first workspace mount. */
  const [initialRunIdForWorkspace, setInitialRunIdForWorkspace] = useState<string | undefined>(undefined)
  const [runNonce, setRunNonce] = useState(0)
  const [batchWorkflow, setBatchWorkflow] = useState<WorkflowDefinition | null>(null)
  // 分享导入（kind 无关：routine 与工作流同一模态）。两阶段——预览拿 token，
  // 提交只回传 token + 分辨率（消毒 payload 留在主进程）。
  const [importOpen, setImportOpen] = useState(false)
  const [importToken, setImportToken] = useState('')
  const [importItems, setImportItems] = useState<SharePreviewItem[]>([])
  const [importError, setImportError] = useState<string | undefined>(undefined)
  // 数字同事卡片的两份只读数据（2026-12-22）：专家名单与近 24 小时运行记录，
  // 随同一次 reload 读取。
  const [experts, setExperts] = useState<Array<{ id: string; name: string; description?: string }>>([])
  const [recentRuns, setRecentRuns] = useState<RoutineRun[]>([])
  /** When recentRuns were read — the window is measured from this stamp, not
   *  from the render clock (a render must not depend on the current time). */
  const [recentRunsAt, setRecentRunsAt] = useState(0)

  const reload = useCallback(async () => {
    try {
      setRoutines(await window.electronAPI.routineList())
      // WORKFLOW_TASKS_UI=false：不拉 workflow 列表（也不渲染卡片/入口）。
      // 数据与 IPC 都还在，翻转开关即恢复。
      if (WORKFLOW_TASKS_UI) {
        const wf = (await window.electronAPI.pipelineWorkflows('list')) as WorkflowDefinition[]
        setWorkflows(wf ?? [])
      }
      setLoadError(null)
      // 数字同事卡片的两份只读数据与任务列表同拍刷新；任一失败只让卡片停在
      // 原处（带 catch 的旁路），不把任务网格的加载判成失败。
      void window.electronAPI.expertList()
        .then((list) => setExperts(list.filter((e) => e.enabled !== false).map((e) => ({ id: e.id, name: e.name, description: e.description ?? undefined }))))
        .catch(() => { /* no roster → no colleague cards */ })
      void window.electronAPI.routineRuns(undefined, COLLEAGUE_RUN_FETCH_LIMIT)
        .then((runs) => { setRecentRunsAt(Date.now()); setRecentRuns(runs ?? []) })
        .catch(() => { /* stale card stats are better than a failed grid */ })
    } catch (err) {
      console.warn('[RoutineCenter] load failed:', err)
      setLoadError({ error: err })
    } finally {
      // 读取失败也算落定——否则页面永远停在骨架上，连失败后的空态都看不到。
      setLoaded(true)
    }
  }, [])

  // eslint-disable-next-line react-hooks/set-state-in-effect -- async data load, setState lands after await
  useEffect(() => { void reload() }, [reload])

  /** Open the wizard (absent id = create; kind 在向导第一步选）。 */
  const openEditor = (routine?: Routine): void => {
    navigate(routine
      ? { kind: 'routines', routineId: routine.id, routineEditing: true }
      : { kind: 'routines', routineEditing: true })
  }
  const openWorkflowEditor = (wf: WorkflowDefinition): void => {
    navigate({ kind: 'routines', workflowId: wf.id, workflowEditing: true })
  }

  const openTemplate = (templateId: string): void => {
    navigate({ kind: 'routines', routineEditing: true, routineTemplateId: templateId })
  }

  /** 工作流模板 → 向导 workflow 分支（模板定义由主进程播种，向导取副本当草稿）。 */
  const openWorkflowTemplate = (templateId: string): void => {
    navigate({ kind: 'routines', workflowEditing: true, workflowTemplateId: templateId })
  }

  /** 分享导入：主进程开文件对话框 → 解析/消毒/校验 → 预览行 + importToken。 */
  const openImport = useCallback(async () => {
    setImportError(undefined)
    const res = await window.electronAPI.shareImportPreview()
      .catch((err: unknown) => ({ canceled: false, error: err instanceof Error ? err.message : String(err) }))
    if (res.canceled) return
    const r = res as { error?: string; importToken?: string; items?: SharePreviewItem[] }
    if (r.error && !r.importToken) {
      message.error(r.error)
      return
    }
    setImportToken(r.importToken ?? '')
    setImportItems(r.items ?? [])
    setImportError(r.error)
    setImportOpen(true)
  }, [message])

  const toggleRoutine = (routine: Routine, checked: boolean): void => {
    window.electronAPI.routineToggle(routine.id, checked)
      .then(() => reload())
      .catch((err: unknown) => notifyFailure('routine.toggle', err, t('notify.toggleFailed')))
  }

  /** 关闭预览：提交与取消都落到这里——重拉一次列表，导入过的行立刻出现。 */
  const closeImport = (): void => {
    setImportOpen(false)
    void reload()
  }

  const openHistory = (routineId: string, runId?: string): void => {
    setInitialRunIdForWorkspace(runId)
    setHistoryOfId(routineId)
  }

  const { runNow, modal: runModal } = useRoutineRunNow((started) => {
    setHistoryOfId(started.id)
    setRunNonce((n) => n + 1)
    void reload()
  })
  const { runBatch, modal: batchModal } = useRoutineBatchRun((started) => {
    setHistoryOfId(started.id)
    setRunNonce((n) => n + 1)
    void reload()
  })
  const { startRun: runWorkflowNow, runModal: workflowRunModal } = useWorkflowRun(() => {
    void reload()
  })

  const removeRoutine = (routine: Routine): void => {
    modal.confirm({
      title: t('routineCenter.deleteTitle', { name: routine.name }),
      content: t('routineCenter.deleteContent'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        try {
          await window.electronAPI.routineDelete(routine.id)
        } catch (err) {
          notifyFailure('routine.delete', err, t('notify.deleteFailed'))
          return
        }
        // The assistant thread dies with its routine — dispose the live
        // main-side session first or a stale engine would hold the context
        // (the editor page did the same before P3 folded it into the wizard).
        await discardAssistConversation(formAssistConversationId(ROUTINE_ASSIST_SPEC.conversationPrefix, routine.id)).catch(() => {})
        void reload()
      },
    })
  }

  const removeWorkflow = (wf: WorkflowDefinition): void => {
    modal.confirm({
      title: t('routineCenter.deleteTitle', { name: wf.name }),
      content: t('routineCenter.deleteContent'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        // 吞错等于谎报删除成功（2026-12-12 Nielsen 审查 P1）：用户以为删了，
        // 重载后任务还在。失败 toast + 抛出让确认框保持开着，可重试。
        try {
          await window.electronAPI.pipelineWorkflows('delete', wf.id)
        } catch (err) {
          notifyFailure('workflow.delete', err, t('notify.deleteFailed'))
          throw err
        }
        void reload()
      },
    })
  }

  const exportItem = (kind: 'routine' | 'workflow', id: string): void => {
    void window.electronAPI.shareExport([{ kind, id }]).then((res) => {
      if (!res.canceled) {
        notify.success(res.path ? t('routineCenter.exportedTo', { path: res.path }) : t('routineCenter.exported'))
      }
    }).catch((err: unknown) => notifyFailure('routine.export', err, t('notify.exportFailed')))
  }

  // ── 复制任务（user 2026-11-18）──
  // 名字递增与触发器的口径在 task-copy.ts（纯函数，单测覆盖）。定时任务的副本
  // 先停用：两份同 cron 的任务会同时跑，而卡片上的开关随时能再打开；手动任务
  // 的 enabled 原样保留——它没有开关可点，停用就成了永久禁用。
  const duplicateRoutine = (routine: Routine): void => {
    window.electronAPI.routineCreate({
      name: copyName(routine.name, t('routine.copySuffix')),
      description: routine.description,
      prompt: routine.prompt,
      params: routine.params,
      icon: routine.icon,
      schedule: routine.schedule,
      enabled: routine.schedule?.cron ? false : routine.enabled,
      skills: routine.skills,
      workspaceDir: routine.workspaceDir,
      approvalMode: routine.approvalMode,
      profileId: routine.profileId,
      timeoutMinutes: routine.timeoutMinutes,
      batch: routine.batch,
      triggers: duplicateTriggers(routine.triggers),
      // 副本沿用负责的同事。
      expertId: routine.expertId,
    }).then(() => {
      notify.success(t('routine.duplicated'))
      void reload()
    }).catch((err: unknown) => notifyFailure('routine.duplicate', err, t('notify.duplicateFailed')))
  }

  const duplicateWorkflow = (wf: WorkflowDefinition): void => {
    void window.electronAPI.pipelineWorkflows('save', {
      ...wf,
      id: `flow-${Date.now()}`,
      name: copyName(wf.name, t('routine.copySuffix')),
      enabled: wf.schedule?.cron ? false : wf.enabled,
      triggers: duplicateTriggers(wf.triggers),
    }).then(() => {
      notify.success(t('routine.duplicated'))
      void reload()
    }).catch((err: unknown) => notifyFailure('routine.duplicate', err, t('notify.duplicateFailed')))
  }

  // ── 混排卡片：两类同壳，按名称排序（不区分是哪一种，user 2026-11-08）。 ──
  // 标签只有两个（user 2026-11-09）：执行计划（手动执行 / 下次运行时间）与
  // 批量数据（配了 CSV 才出现）。其余的定时 Tag、最近运行、变量列表一律不展示。
  interface TaskCard {
    key: string
    name: string
    description: string
    /** 标签一「执行计划」。 */
    planText: string
    /** 标签二「批量数据」——只在配了 CSV 时出现。 */
    batchPill: boolean
    /** 设定了有效的定时执行计划 → 卡片才出启用开关（user 2026-11-09）。 */
    scheduled: boolean
    enabled: boolean
    onToggle: (checked: boolean) => void
    onRun: () => void
    onBatch?: () => void
    onEdit: () => void
    onDuplicate: () => void
    onExport: () => void
    onDelete: () => void
    onOpen: () => void
  }
  const cards: TaskCard[] = []
  for (const routine of routines) {
    const plan = planOf(t, routine.enabled, routine.schedule?.cron)
    cards.push({
      key: `routine:${routine.id}`,
      name: routine.name,
      description: routine.description || (routine.prompt ? t('routineCenter.descriptionPrompt', { prompt: routine.prompt }) : ''),
      planText: plan.planText,
      batchPill: !!routine.batch?.csvPath,
      scheduled: plan.scheduled,
      enabled: routine.enabled,
      onToggle: (checked) => {
        window.electronAPI.routineToggle(routine.id, checked)
          .then(() => reload())
          .catch((err: unknown) => {
            notifyFailure('routine.toggle', err, t('notify.toggleFailed'))
            reload()
          })
      },
      onRun: () => runNow(routine),
      onBatch: routine.batch?.csvPath ? () => runBatch(routine) : undefined,
      onEdit: () => openEditor(routine),
      onDuplicate: () => duplicateRoutine(routine),
      onExport: () => exportItem('routine', routine.id),
      onDelete: () => removeRoutine(routine),
      onOpen: () => openHistory(routine.id),
    })
  }
  // WORKFLOW_TASKS_UI=false：workflow 卡片整段不进网格——列表里的既有定义
  // （只在开发机/0.5.x 预览产生过）因此不可见、不可编辑、不可运行。
  if (WORKFLOW_TASKS_UI) for (const wf of workflows) {
    const enabled = wf.enabled !== false
    const plan = planOf(t, enabled, wf.schedule?.cron)
    cards.push({
      key: `workflow:${wf.id}`,
      name: wf.name,
      description: wf.description || wf.objective || t('routineCenter.descriptionNodes', { count: wf.nodes.length }),
      planText: plan.planText,
      batchPill: !!wf.batch?.csvPath,
      scheduled: plan.scheduled,
      enabled,
      onToggle: (checked) => {
        window.electronAPI.pipelineWorkflows('toggle', { id: wf.id, enabled: checked })
          .then(() => reload())
          .catch((err: unknown) => {
            notifyFailure('routine.toggle', err, t('notify.toggleFailed'))
            reload()
          })
      },
      onRun: () => runWorkflowNow(wf),
      onBatch: wf.batch?.csvPath ? () => setBatchWorkflow(wf) : undefined,
      onEdit: () => openWorkflowEditor(wf),
      onDuplicate: () => duplicateWorkflow(wf),
      onExport: () => exportItem('workflow', wf.id),
      onDelete: () => removeWorkflow(wf),
      onOpen: () => openWorkflowEditor(wf),
    })
  }
  cards.sort((a, b) => a.name.localeCompare(b.name))
  // 数字同事卡片只统计近 24 小时的运行（以读取那一拍为基准）。
  const runsInWindow = recentRuns.filter((run) => recentRunsAt - Date.parse(run.startedAt) < COLLEAGUE_RUN_WINDOW_MS)

  return (
    /* flex column：workspace 分支整页接管（height:100% 百分比高度照旧解析）。 */
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column', background: 'var(--pm-bg)', overflow: 'hidden' }}>
      <style>{CENTER_STYLES}</style>
      {runModal}
      {batchModal}
      {WORKFLOW_TASKS_UI && workflowRunModal}
      {WORKFLOW_TASKS_UI && (
        <WorkflowBatchModal
          workflow={batchWorkflow}
          open={batchWorkflow != null}
          onClose={() => setBatchWorkflow(null)}
          onStarted={() => notify.success(t('workflow.runStarted'))}
        />
      )}
      {/* 分享导入预览（kind 无关：routine 与工作流共用） */}
      <ShareImportModal
        open={importOpen}
        importToken={importToken}
        items={importItems}
        error={importError}
        onClose={closeImport}
      />
      {historyOfId != null ? (
        <RoutineWorkspace
          routines={routines}
          initialRoutineId={historyOfId}
          initialRunId={initialRunIdForWorkspace}
          activeRunNonce={runNonce}
          onBack={() => { setHistoryOfId(null); setInitialRunIdForWorkspace(undefined); void reload() }}
          onEdit={(r) => openEditor(r)}
          onRunNow={runNow}
          onRunBatch={runBatch}
        />
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          {/* ── 左：混排卡片网格 + 推荐模板（列内滚动，user 2026-09-24 裁定） ── */}
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', minHeight: 0, overflowY: 'auto' }}>
            <section data-section="tasks" style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', padding: '24px 24px 0' }}>
              <SectionHead
                title={t('routine.myTasks')}
                note={cards.length > 0 ? String(cards.length) : undefined}
                action={(
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    {/* 导入分享（user 2026-11-09：放在「新建任务」左侧）——空列表
                        也要在：从分享文件起步是这个入口最自然的时刻。空态下没有
                        「新建任务」按钮（卡片是创建面），所以这里只剩导入一颗。 */}
                    <Button icon={<ImportOutlined />} data-action="share-import" onClick={() => void openImport()}>
                      {t('share.import')}
                    </Button>
                    {cards.length > 0 && (
                      <Button type="primary" icon={<PlusOutlined />} onClick={() => openEditor()}>
                        {t('routine.createTask')}
                      </Button>
                    )}
                  </div>
                )}
              />
              <ColleaguesSection
                experts={experts}
                routines={routines}
                recentRuns={runsInWindow}
                onToggle={toggleRoutine}
                onRun={runNow}
                onAssign={(expertId) => navigate({ kind: 'routines', routineEditing: true, routineExpertId: expertId })}
                onOpen={(r) => openHistory(r.id)}
              />
              {loaded && loadError ? (
                <LoadErrorState error={loadError.error} onRetry={() => void reload()} style={{ padding: '8px 0 12px', marginBlock: 0, textAlign: 'left' }} />
              ) : (
                loaded && cards.length === 0 && (
                  <EmptyState title={t('routine.emptyHint')} style={{ padding: '8px 0 12px', marginBlock: 0, textAlign: 'left' }} />
                )
              )}
              {!loaded ? (
                // 首载在途：按任务卡自己的形状占位（标题 + 两行简介 + 计划胶囊 +
                // 动作行），与真卡同栅格——数据落地时网格与下方模板区都不跳。
                <Skeleton label={t('common.loading')} style={CARD_GRID}>
                  {[0, 1, 2].map((i) => (
                    <div key={i} style={{ display: 'flex', flexDirection: 'column', borderRadius: 12, border: '1px solid var(--pm-border-hairline)', padding: '14px 16px' }}>
                      <SkeletonBar width={`${52 - i * 10}%`} height={14} />
                      <SkeletonBar height={12} style={{ marginTop: 8 }} />
                      <SkeletonBar width="62%" height={12} style={{ marginTop: 6 }} />
                      <SkeletonBar width={112} height={18} radius={RADIUS.sm} style={{ marginTop: 10 }} />
                      <div style={{ display: 'flex', alignItems: 'center', marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--pm-border-faint)' }}>
                        <SkeletonBar width={24} height={14} radius={RADIUS.pill} />
                        <SkeletonBar width={18} height={14} style={{ marginInlineStart: 'auto' }} />
                      </div>
                    </div>
                  ))}
                </Skeleton>
              ) : (
                <div style={CARD_GRID}>
                  {cards.map((card) => (
                    <div
                      key={card.key}
                      className="routine-card"
                      role="button"
                      tabIndex={0}
                      aria-label={card.name}
                      style={{ display: 'flex', flexDirection: 'column', borderRadius: 12, border: '1px solid var(--pm-border-hairline)', padding: '14px 16px' }}
                      onClick={card.onOpen}
                      onKeyDown={(e) => {
                        // Enter/Space 激活（button 语义）；页脚动作已 stopPropagation
                        // 挡住冒泡点击，键盘同样只在卡片本体聚焦时触发。
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          card.onOpen()
                        }
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span style={{ fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {card.name}
                        </span>
                      </div>
                      <Tooltip title={card.description} styles={{ root: { maxWidth: 420 } }}>
                        <div
                          data-routine-desc
                          style={{
                            fontSize: 12, color: 'var(--pm-text-quiet)', marginTop: 6, minHeight: 36,
                            display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                          }}
                        >
                          {card.description}
                        </div>
                      </Tooltip>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 10 }}>
                        <span className="routine-pill" data-pill="plan"><ClockCircleOutlined />{card.planText}</span>
                        {card.batchPill && <span className="routine-pill" data-pill="batch"><DatabaseOutlined />{t('routineCenter.batchData')}</span>}
                      </div>
                      <div
                        style={{ display: 'flex', alignItems: 'center', gap: 2, marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--pm-border-faint)' }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {card.scheduled && (
                          <Switch size="small" checked={card.enabled} onChange={card.onToggle} data-action="task-toggle" />
                        )}
                        <span style={{ flex: 1 }} />
                        <Tooltip title={card.enabled === false ? t('routineWorkspace.disabled') : t('routineWorkspace.runNow')}>
                          <Button type="text" disabled={card.enabled === false} icon={<PlayCircleOutlined style={{ fontSize: 18 }} />} onClick={card.onRun} />
                        </Tooltip>
                        {card.onBatch && (
                          <Tooltip title={t('routineWorkspace.runBatch')}>
                            <Button type="text" icon={<DatabaseOutlined style={{ fontSize: 15 }} />} data-action="batch-run" onClick={card.onBatch} />
                          </Tooltip>
                        )}
                        <Tooltip title={t('common.edit')}>
                          <Button type="text" icon={<EditOutlined style={{ fontSize: 15 }} />} onClick={card.onEdit} />
                        </Tooltip>
                        <Tooltip title={t('routine.duplicate')}>
                          <Button type="text" icon={<CopyOutlined style={{ fontSize: 15 }} />} data-action="task-duplicate" onClick={card.onDuplicate} />
                        </Tooltip>
                        <Tooltip title={t('routineCenter.export')}>
                          <Button type="text" icon={<ExportOutlined style={{ fontSize: 15 }} />} data-action="share-export" onClick={card.onExport} />
                        </Tooltip>
                        {/* 删除降权（user 2026-12-07「删除和其它同权」）：收进 ⋯
                            菜单——破坏性动作不该和运行/编辑并排常驻同一行。
                            确认弹窗仍在 card.onDelete（removeRoutine/removeWorkflow）。 */}
                        <Dropdown
                          menu={{
                            items: [{ key: 'delete', label: t('common.delete'), danger: true, 'data-action': 'task-delete' }],
                            onClick: ({ key }) => { if (key === 'delete') card.onDelete() },
                          }}
                          trigger={['click']}
                        >
                          <Button type="text" icon={<EllipsisOutlined style={{ fontSize: 15 }} />} data-action="task-more" />
                        </Dropdown>
                      </div>
                    </div>
                  ))}

                  {cards.length === 0 && (
                    <button type="button" data-action="create-task" className="routine-new-card" onClick={() => openEditor()}>
                      <PlusOutlined />
                      {t('routine.createTask')}
                    </button>
                  )}
                </div>
              )}
            </section>

            <section data-section="templates" style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', padding: '24px 24px 20px' }}>
              <SectionHead title={t('routine.templates')} note={t('routine.templatesHint')} />
              <div style={TEMPLATE_GRID}>
                {ROUTINE_TEMPLATES.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    data-template={template.id}
                    className="routine-template"
                    onClick={() => openTemplate(template.id)}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-text-strong)' }}>
                        {template.name[locale] || template.name.zh}
                      </span>
                      {template.cron && (
                        <span className="routine-pill">
                          <ClockCircleOutlined />{routineScheduleLabel(template.cron, locale)}
                        </span>
                      )}
                    </span>
                    <span style={{ fontSize: 12, color: 'var(--pm-text-quiet)', lineHeight: '18px' }}>
                      {template.description[locale] || template.description.zh}
                    </span>
                  </button>
                ))}
              </div>
              {/* 工作流模板（user 2026-11-18）：内置工作流的「新建起点」。与上面
                  同一契约——点击只把定义带进向导做草稿，保存后才创建。 */}
              {WORKFLOW_TASKS_UI && (
                <>
                  <div style={{ fontSize: 12, color: 'var(--pm-text-muted)', margin: '16px 0 8px' }}>
                    {t('routine.workflowTemplates')}
                  </div>
                  <div style={TEMPLATE_GRID}>
                    {WORKFLOW_TEMPLATE_ENTRIES.map((template) => (
                      <button
                        key={template.id}
                        type="button"
                        data-workflow-template={template.id}
                        className="routine-template"
                        onClick={() => openWorkflowTemplate(template.id)}
                      >
                        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--pm-text-strong)' }}>
                            {template.name[locale] || template.name.zh}
                          </span>
                          <span className="routine-pill">{t('routine.workflowBadge')}</span>
                        </span>
                        <span style={{ fontSize: 12, color: 'var(--pm-text-quiet)', lineHeight: '18px' }}>
                          {template.description[locale] || template.description.zh}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </section>
          </div>

          {/* ── 右：统一运行时间线（两类任务归并） ── */}
          <UnifiedRunsSidebar
            routines={routines}
            onOpenRoutineRun={openHistory}
            onRoutineChanged={reload}
          />
        </div>
      )}
    </div>
  )
}

export default RoutineCenter
