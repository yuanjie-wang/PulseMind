// ── 任务中心的「数字同事」分区（2026-12-22）──
// 按负责的专家分组看任务。从 RoutineCenter 拆出来是为了让那一页只多几行
// 引用——它是混排卡片的壳，这里是独立的小面板。展示组件：数据由任务中心
// 传进来，动作经回调交还，本文件不做 IPC。
//
// 同日退役的两块（user「还是不太行，把【一句话创建】【每日简报】都去掉吧」）：
// 一句话创建的入口卡与每日简报的开启卡片都不再存在——前者连同向导里的
// 自动发送一起拆除，后者随简报功能整体退场（主进程启动时清扫播种任务）。

import React from 'react'
import { Button, Switch, Tooltip } from 'antd'
import { PlusOutlined, RightOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import type { Routine, RoutineRun } from '../../../../shared/types/routine'

const PANEL = {
  border: '1px solid var(--pm-border-hairline)',
  borderRadius: 12,
  padding: '14px 16px',
  background: 'var(--pm-elevated)',
} as const
const MUTED = { fontSize: 12, color: 'var(--pm-text-muted)' } as const
const ROW = { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } as const

/** One colleague's 24-hour activity. */
interface ColleagueActivity {
  tasks: Routine[]
  runs: RoutineRun[]
  failed: number
  last: RoutineRun | null
}

export interface ColleaguesSectionProps {
  experts: Array<{ id: string; name: string; description?: string }>
  routines: Routine[]
  /** Runs started inside the window (already filtered by the caller). */
  recentRuns: RoutineRun[]
  onToggle: (routine: Routine, enabled: boolean) => void
  onRun: (routine: Routine) => void
  onAssign: (expertId: string) => void
  onOpen: (routine: Routine) => void
}

/** 数字同事：按负责的专家分组看任务。一位同事 = 一张卡；没有任务的专家不出现
 *  （名单里的人不是每位都接了活）。任务本身仍在下方的混排网格里，这里只是
 *  另一个看它们的角度。 */
export function ColleaguesSection({ experts, routines, recentRuns, onToggle, onRun, onAssign, onOpen }: ColleaguesSectionProps): React.ReactElement | null {
  const { t } = useTranslation()
  const byExpert = new Map<string, ColleagueActivity>()
  for (const routine of routines) {
    if (!routine.expertId) continue
    const activity = byExpert.get(routine.expertId) ?? { tasks: [], runs: [], failed: 0, last: null }
    activity.tasks.push(routine)
    byExpert.set(routine.expertId, activity)
  }
  for (const run of recentRuns) {
    const owner = routines.find((r) => r.id === run.routineId)?.expertId
    const activity = owner ? byExpert.get(owner) : undefined
    if (!activity) continue
    activity.runs.push(run)
    if (run.status === 'failed') activity.failed += 1
    if (!activity.last || run.startedAt > activity.last.startedAt) activity.last = run
  }
  const cards = experts.filter((e) => byExpert.has(e.id))
  if (cards.length === 0) return null
  return (
    <section data-section="colleagues" style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 10 }}>
        <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--pm-text-strong)' }}>{t('routineCenter.colleaguesTitle')}</span>
        <span style={MUTED}>{t('routineCenter.colleaguesNote')}</span>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 12 }}>
        {cards.map((expert) => {
          const activity = byExpert.get(expert.id)!
          const lastStatus = activity.last
            ? activity.last.status === 'success'
              ? t('routineWorkspace.statusSuccess')
              : activity.last.status === 'running'
                ? t('routineWorkspace.statusRunning')
                : t('routineWorkspace.statusFailed')
            : ''
          return (
            <div key={expert.id} data-colleague={expert.id} style={{ ...PANEL, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{expert.name}</span>
                <Button size="small" icon={<PlusOutlined />} data-action="colleague-assign" onClick={() => onAssign(expert.id)}>
                  {t('routineCenter.colleagueAssign')}
                </Button>
              </div>
              {expert.description && (
                <div style={{ ...MUTED, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{expert.description}</div>
              )}
              <div style={{ ...MUTED }}>
                {activity.runs.length === 0
                  ? t('routineCenter.colleagueRuns24hNone')
                  : t('routineCenter.colleagueRuns24h', { count: activity.runs.length }) + (activity.failed > 0 ? t('routineCenter.colleagueRuns24hFailed', { count: activity.failed }) : '')}
                {activity.last ? ` · ${t('routineCenter.colleagueLastRun', { status: lastStatus })}` : ''}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {activity.tasks.map((task) => (
                  <div key={task.id} style={{ ...ROW, justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      data-action="colleague-task-open"
                      style={{ flex: 1, minWidth: 0, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', padding: 0, border: 0, background: 'none', color: 'var(--pm-link)', cursor: 'pointer', font: 'inherit' }}
                      onClick={() => onOpen(task)}
                    >
                      {task.name}
                    </button>
                    {task.schedule?.cron && (
                      <Tooltip title={task.enabled ? undefined : t('routineWorkspace.disabled')}>
                        <Switch size="small" checked={task.enabled} onChange={(checked) => onToggle(task, checked)} />
                      </Tooltip>
                    )}
                    <Tooltip title={t('routineWorkspace.runNow')}>
                      <Button size="small" type="text" disabled={task.enabled === false} onClick={() => onRun(task)} aria-label={t('routineWorkspace.runNow')}>
                        <RightOutlined />
                      </Button>
                    </Tooltip>
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}
