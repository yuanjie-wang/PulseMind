// ── Routine run workspace (PLAN-0.4.0 M4.3 revision) ──
// Three-pane run inspector entered from the card grid's 运行历史 action or
// right after 立即运行: task list · run history (latest selected by default) ·
// the selected run's conversation. The conversation pane is a real hosted
// session view: a running run streams in live via the session event mirror,
// and the composer underneath lets the user continue the conversation after
// the automated prompt — same transcript/composer components as the main chat.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Button, Dropdown, Progress, Spin, Tooltip } from 'antd'
import {
  ArrowLeftOutlined,
  CheckCircleFilled,
  CheckOutlined,
  ClearOutlined,
  CloseCircleFilled,
  DatabaseOutlined,
  DeleteOutlined,
  EditOutlined,
  ExclamationCircleFilled,
  LoadingOutlined,
  MinusCircleOutlined,
  PlayCircleOutlined,
  ReloadOutlined,
  PauseCircleOutlined,
} from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { useSettings } from '../../hooks/SettingsContext'
import { retentionOptions } from '../settings/retention-options'
import { useHostedAgentSession } from '../../hooks/useHostedAgentSession'
import { TranscriptView } from '../chat/TranscriptView'
import { InputArea } from '../chat/InputArea'
import { projectContextUsed } from '../chat/ContextRing'
import { sessionCacheHitRate } from '../../../../shared/agent-session/message-stats'
import { describeRelativeTimeText } from '../../utils/relative-time'
import { PANE_ROW_STYLES } from './pane-styles'
import { EmptyState } from '../common/EmptyState'
import { Skeleton } from '../common/Skeleton'
import { stopRunConfirm, stopRoutineRun } from './stop-run'
import type { Routine, RoutineRun } from '../../../../shared/types/routine'
import type { MenuProps } from 'antd'
import { DEFAULT_BATCH_TIMEOUT_MINUTES } from '../../../../shared/routine/batch'
import { formatDateTime } from '../../utils/datetime'

/** How often run rows (statuses, newly fired scheduled runs) are refreshed. */
const RUNS_POLL_MS = 3000

// Retention choices are shared with conversation management and the settings page's 数据清理.

export const RUN_STATUS_TAG: Record<RoutineRun['status'], { color?: string; labelKey: string }> = {
  running: { color: 'processing', labelKey: 'routineWorkspace.statusRunning' },
  success: { color: 'success', labelKey: 'routineWorkspace.statusSuccess' },
  failed: { color: 'error', labelKey: 'routineWorkspace.statusFailed' },
  skipped: { labelKey: 'routineWorkspace.statusSkipped' },
  // Batch parents only: some rows succeeded, some failed — neither 全绿 nor
  // 全红 is honest about that.
  partial: { color: 'warning', labelKey: 'routineWorkspace.statusPartial' },
}

/** Status as a glyph — a run list scans better as a column of icons than as
 *  text tags; the wording survives in the tooltip. Exported so the routines
 *  landing page's "recent runs" sidebar can reuse the same column of glyphs
 *  without duplicating the colour/shape vocabulary. */
// The success/failure glyph hues stay literals on purpose (the same judgment
// as the plan graph's): antd's green-6/red-5 carry enough contrast on a dark
// ground as-is, and the run list's status column must not shift hue with the
// theme — only the neutral ink around it does.
export const RUN_STATUS_ICONS: Record<RoutineRun['status'], React.ReactNode> = {
  running: <LoadingOutlined spin style={{ color: 'var(--pm-link)' }} />,
  success: <CheckCircleFilled style={{ color: '#52c41a' }} />,
  failed: <CloseCircleFilled style={{ color: '#ff4d4f' }} />,
  skipped: <MinusCircleOutlined style={{ color: 'var(--pm-text-faint)' }} />,
  partial: <ExclamationCircleFilled style={{ color: '#faad14' }} />,
}

export function RunStatusIcon({ status }: { status: RoutineRun['status'] }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <Tooltip title={t(RUN_STATUS_TAG[status].labelKey)}>
      <span style={{ fontSize: 15, lineHeight: 1, display: 'inline-flex', cursor: 'default' }}>
        {RUN_STATUS_ICONS[status]}
      </span>
    </Tooltip>
  )
}

export interface RoutineWorkspaceProps {
  routines: Routine[]
  /** Task preselected when entering the workspace (the card that was clicked). */
  initialRoutineId: string
  /** A specific run to preselect on first mount — passed when the user clicks a
   *  run row in the landing sidebar. If absent (or no longer present), the
   *  newest run is selected, matching the "open a card" path. */
  initialRunId?: string
  /** Bumped by the parent whenever a new run starts — refetch and select the
   *  fresh run (the card-grid 立即运行 can fire while this pane is open). */
  activeRunNonce?: number
  onBack: () => void
  onEdit: (routine: Routine) => void
  onRunNow: (routine: Routine) => void
  /** Opens the batch start dialog (BatchRunModal) — the workspace only hosts
   *  the entry; the dialog and the IPC live with the landing page's hook. */
  onRunBatch: (routine: Routine) => void
}

export function RoutineWorkspace({ routines, initialRoutineId, initialRunId, activeRunNonce, onBack, onEdit, onRunNow, onRunBatch }: RoutineWorkspaceProps): React.ReactElement {
  const { t } = useTranslation()
  const { modal } = AntdApp.useApp()
  const { settings, saveSettings } = useSettings()
  const [routineId, setRoutineId] = useState(initialRoutineId)
  const [runs, setRuns] = useState<RoutineRun[]>([])
  /** False until the first runs round-trip settles. `[]` before that is a
   *  LOADING state, not「还没有运行记录」— without the flag the pane flashed
   *  the empty state on every open for the length of the IPC. */
  const [runsLoaded, setRunsLoaded] = useState(false)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  /** When runs were fetched — render stays pure by not calling Date.now(). */
  const [runsFetchedAt, setRunsFetchedAt] = useState(0)

  const routine = routines.find((r) => r.id === routineId) ?? null
  const selectedRun = runs.find((r) => r.id === selectedRunId) ?? null
  const selectedConvId = selectedRun?.conversationId
  /** The runner-driven phase owns the loop; the composer parks while it runs. */
  const unattended = selectedRun?.status === 'running'
  const retentionDays = settings.routineRunRetentionDays ?? 0

  /** Fetch a task's runs, selecting `preferRunId` when still present, else the
   *  newest (list comes back newest-first). */
  const openRuns = useCallback(async (id: string, preferRunId?: string): Promise<void> => {
    const list = await window.electronAPI.routineRuns(id, 30).catch(() => [] as RoutineRun[])
    setRuns(list)
    setRunsLoaded(true)
    setRunsFetchedAt(Date.now())
    const next = (preferRunId ? list.find((r) => r.id === preferRunId) : undefined) ?? list[0] ?? null
    setSelectedRunId(next?.id ?? null)
  }, [])

  // First mount honours an `initialRunId` (a run-row click from the landing
  // sidebar) — selecting that run if it is still present, else the newest.
  // Subsequent routine switches from the left pane fall back to the newest, so
  // a stale initialRunId from the entry card never leaks onto another task.
  const didInitRef = useRef(false)

  useEffect(() => {
    const prefer = !didInitRef.current ? initialRunId : undefined
    didInitRef.current = true
    void openRuns(routineId, prefer)
  }, [routineId, openRuns, initialRunId])

  // Light poll of the runs list: status transitions and scheduled fires show
  // up without a manual refresh.
  useEffect(() => {
    const timer = setInterval(() => { void openRuns(routineId, selectedRunId ?? undefined) }, RUNS_POLL_MS)
    return () => clearInterval(timer)
  }, [routineId, selectedRunId, openRuns])

  // A run started from elsewhere (card grid 立即运行 / scheduler while open):
  // jump to the newest run.
  const lastNonceRef = useRef(activeRunNonce ?? 0)
  useEffect(() => {
    const nonce = activeRunNonce ?? 0
    if (nonce === lastNonceRef.current) return
    lastNonceRef.current = nonce
    void openRuns(routineId)
  }, [activeRunNonce, routineId, openRuns])

  const refresh = (): void => {
    setRefreshing(true)
    void openRuns(routineId, selectedRunId ?? undefined).finally(() => setRefreshing(false))
  }

  /** Refetch keeping the current selection when it survived (falls back to the
   *  newest run when it was the one just deleted). */
  const refreshKeeping = (goneRunId?: string): Promise<void> =>
    openRuns(routineId, goneRunId && goneRunId === selectedRunId ? undefined : selectedRunId ?? undefined)

  /** 停止 for whatever run row this surface shows — a single run reaches the
   *  runner's own handle, a batch parent its pool (stop-run.ts). The refresh
   *  matters: the settle happens main-side, so the middle pane would otherwise
   *  keep reading 运行中 until the next 3s poll, and the header's button with it. */
  const stopRun = (run: RoutineRun): void => {
    const { title, content } = stopRunConfirm(run, t)
    modal.confirm({
      title,
      content,
      okText: t('routineWorkspace.stop'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        try {
          await stopRoutineRun(run)
        } catch (err) {
          notifyFailure('routine.stopRun', err, t('notify.stopFailed'))
          throw err
        }
        await openRuns(routineId, run.id)
      },
    })
  }

  // ── Cleanup (手动清理 + 保留策略) ──

  const removeRun = (run: RoutineRun): void => {
    modal.confirm({
      title: t('routineWorkspace.deleteRunTitle'),
      content: t('routineWorkspace.deleteRunContent'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        // 失败要看得见且确认框保持开着（2026-12-12 Nielsen 审查 P1）：原来
        // 只有控制台一行，用户以为删掉了。
        try {
          await window.electronAPI.routineRunDelete(run.id)
        } catch (err) {
          notifyFailure('routine.removeRun', err, t('notify.deleteFailed'))
          throw err
        }
        await refreshKeeping(run.id)
      },
    })
  }

  const clearRuns = (): void => {
    modal.confirm({
      title: t('routineWorkspace.clearRunsTitle', { name: routine?.name ?? t('routineWorkspace.clearRunsCurrentTask') }),
      content: t('routineWorkspace.clearRunsContent'),
      okText: t('routineWorkspace.clearRunsOk'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        let removed: number
        try {
          removed = await window.electronAPI.routineRunsClear(routineId)
        } catch (err) {
          notifyFailure('routine.clearRuns', err, t('notify.clearFailed'))
          throw err
        }
        notify.success(t('routineWorkspace.clearRunsDone', { count: removed }))
        await openRuns(routineId)
      },
    })
  }

  /** Persist the retention policy — enforced at every app start (see
   *  routine-scheduler), so the saved value is the whole contract. */
  const setRetention = async (days: number): Promise<void> => {
    if (days === retentionDays) return
    try {
      await saveSettings({ ...settings, routineRunRetentionDays: days })
      notify.success(days === 0 ? t('routineWorkspace.retentionKeepForever') : t('routineWorkspace.retentionAutoCleanup', { days }))
    } catch (err) {
      notifyFailure('routine.retention', err, t('notify.saveFailed'))
    }
  }

  const pruneNow = async (): Promise<void> => {
    // 失败与「无事可清」必须可分辨（2026-12-12 Nielsen 审查 P1）：原来
    // `.catch(() => 0)` 把失败也报成「没有需要清理的过期记录」。
    let removed: number
    try {
      removed = await window.electronAPI.routineRunsPrune()
    } catch (err) {
      notifyFailure('routine.pruneNow', err, t('notify.clearFailed'))
      return
    }
    notify.success(removed > 0 ? t('routineWorkspace.pruneDone', { count: removed }) : t('routineWorkspace.pruneNothing'))
    await refreshKeeping()
  }

  const cleanupMenu: MenuProps = {
    items: [
      {
        key: 'retention',
        type: 'group',
        label: t('routineWorkspace.retentionGroup'),
        children: retentionOptions(t).map((o) => ({
          key: `retention:${o.days}`,
          label: o.days === retentionDays ? <><CheckOutlined style={{ marginRight: 4 }} />{o.label}</> : o.label,
        })),
      },
      { type: 'divider' },
      { key: 'prune', label: t('routineWorkspace.pruneNow'), icon: <ClearOutlined />, disabled: retentionDays === 0 },
      { key: 'clear', label: t('routineWorkspace.clearCurrent'), icon: <DeleteOutlined />, danger: true },
    ],
    onClick: ({ key }) => {
      if (key.startsWith('retention:')) void setRetention(Number(key.slice('retention:'.length)))
      else if (key === 'prune') void pruneNow()
      else if (key === 'clear') clearRuns()
    },
  }

  const scheduleText = (r: Routine): string =>
    r.enabled ? (r.schedule ? t('routine.triggerSchedule') : t('routine.triggerManual')) : t('routineWorkspace.disabled')

  return (
    <div style={{ height: '100%', display: 'flex', background: 'var(--pm-bg)', overflow: 'hidden' }}>
      <style>{PANE_ROW_STYLES}</style>
      {/* Left — task list */}
      <div style={{ width: 232, borderRight: '1px solid var(--pm-border-hairline)', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '12px 12px 8px' }}>
          <Tooltip title={t('routineWorkspace.backToCards')}>
            <Button type="text" size="small" icon={<ArrowLeftOutlined />} onClick={onBack} />
          </Tooltip>
          <span style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{t('routineWorkspace.taskCenter')}</span>
        </div>
        {/* 运行/批量/编辑在每一行内（悬停显示），按钮作用于它所在的那一行，
            不再放在列表头部作用于「当前选中」而引起误解。 */}
        <div style={{ flex: 1, overflow: 'auto', padding: '0 8px 12px' }}>
          {routines.map((r) => {
            const active = r.id === routineId
            return (
              <div
                key={r.id}
                className={`pane-row${active ? ' pane-row--active' : ''}`}
                style={{ marginBottom: 2 }}
                onClick={() => setRoutineId(r.id)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 2 }}>
                  <div style={{
                    flex: 1, minWidth: 0,
                    fontSize: 13, fontWeight: active ? 600 : 400,
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {r.name}
                  </div>
                  <Tooltip title={t('routineWorkspace.runNow')}>
                    <Button
                      className="pane-row-action"
                      type="text"
                      size="small"
                      icon={<PlayCircleOutlined style={{ fontSize: 12 }} />}
                      onClick={(e) => { e.stopPropagation(); setRoutineId(r.id); onRunNow(r) }}
                    />
                  </Tooltip>
                  {!!r.batch?.csvPath && (
                    <Tooltip title={t('routineWorkspace.runBatch')}>
                      <Button
                        className="pane-row-action"
                        type="text"
                        size="small"
                        icon={<DatabaseOutlined style={{ fontSize: 12 }} />}
                        onClick={(e) => { e.stopPropagation(); setRoutineId(r.id); onRunBatch(r) }}
                      />
                    </Tooltip>
                  )}
                  <Tooltip title={t('common.edit')}>
                    <Button
                      className="pane-row-action"
                      type="text"
                      size="small"
                      icon={<EditOutlined style={{ fontSize: 12 }} />}
                      onClick={(e) => { e.stopPropagation(); onEdit(r) }}
                    />
                  </Tooltip>
                </div>
                <div style={{ fontSize: 11, color: 'var(--pm-text-soft)', marginTop: 2 }}>{scheduleText(r)}</div>
              </div>
            )
          })}
        </div>
      </div>

      {/* Middle — run history of the selected task */}
      <div style={{ width: 300, borderRight: '1px solid var(--pm-border-hairline)', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '12px 14px 8px' }}>
          <span style={{ fontSize: 13, fontWeight: 600, flex: 1 }}>{t('routineWorkspace.runHistory')}</span>
          <Tooltip title={t('routineWorkspace.refreshRuns')}>
            <Button type="text" size="small" icon={refreshing ? <Spin size="small" /> : <ReloadOutlined />} onClick={refresh} />
          </Tooltip>
          <Dropdown menu={cleanupMenu} trigger={['click']} placement="bottomRight">
            <Button type="text" size="small" title={t('routineWorkspace.cleanupMenuTitle')} icon={<ClearOutlined />} />
          </Dropdown>
        </div>
        <div style={{ flex: 1, overflow: 'auto', padding: '0 10px 12px' }}>
          {!runsLoaded ? (
            <Skeleton variant="rows" rows={4} label={t('common.loading')} style={{ padding: '4px 0' }} />
          ) : runs.length === 0 ? (
            <EmptyState compact title={t('routineWorkspace.noRuns')} />
          ) : null}
          {runs.map((run) => {
            const active = run.id === selectedRunId
            return (
              <div
                key={run.id}
                className={`pane-row${active ? ' pane-row--active' : ''}`}
                style={{ marginBottom: 4 }}
                onClick={() => setSelectedRunId(run.id)}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <RunStatusIcon status={run.status} />
                  <span style={{ fontSize: 13, color: 'var(--pm-ink)' }}>
                    {run.batch ? t('routineWorkspace.batchRows', { rows: run.batch.totalRows }) : run.trigger === 'schedule' ? t('routine.triggerSchedule') : t('routine.triggerManual')}
                  </span>
                  {/* When a run started is information, not decoration: muted ink
                      (the faintest rung it wore was #bbb on white, 1.9:1). */}
                  <span style={{ fontSize: 11, color: 'var(--pm-text-muted)', marginInlineStart: 'auto' }}>
                    {describeRelativeTimeText(run.startedAt, runsFetchedAt, t) ?? formatDateTime(run.startedAt)}
                  </span>
                  {/* 停止 sits in the same hover-revealed action slot as the
                      delete beside it — the row's own escape hatch, so a run
                      started from anywhere (card, schedule, retry row) can be
                      stopped where it is listed, not only from its pane. */}
                  {run.status === 'running' && (
                    <Tooltip title={run.batch ? t('routineWorkspace.stopBatchTooltip') : t('routineWorkspace.stopTooltip')}>
                      <Button
                        className="pane-row-action"
                        type="text"
                        size="small"
                        icon={<PauseCircleOutlined style={{ fontSize: 12 }} />}
                        onClick={(e) => { e.stopPropagation(); stopRun(run) }}
                      />
                    </Tooltip>
                  )}
                  <Tooltip title={run.status === 'running' ? t('routineWorkspace.deleteRunningTooltip') : t('routineWorkspace.deleteTooltip')}>
                    <Button
                      className="pane-row-action"
                      type="text"
                      size="small"
                      danger
                      disabled={run.status === 'running'}
                      icon={<DeleteOutlined style={{ fontSize: 12 }} />}
                      onClick={(e) => { e.stopPropagation(); removeRun(run) }}
                    />
                  </Tooltip>
                </div>
                {run.error && (
                  <div style={{
                    fontSize: 11, color: 'var(--pm-error)', marginTop: 4,
                    display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                  }}>
                    {run.error}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* Right — the selected run: a batch parent shows its per-row table
          (clicking a row drills into that row's conversation); a single run
          goes straight to the conversation (live while running, and the user
          can continue it once the automated prompt is done). */}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {selectedRun?.batch ? (
          <BatchRunView
            key={selectedRun.id}
            run={selectedRun}
            routine={routine}
            onResumed={() => { void openRuns(routineId, selectedRunId ?? undefined) }}
          />
        ) : (
          <>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 20px', borderBottom: '1px solid var(--pm-border-hairline)' }}>
              {selectedRun ? (
                <>
                  <RunStatusIcon status={selectedRun.status} />
                  <span style={{ fontSize: 12, color: 'var(--pm-text-quiet)' }}>{selectedRun.trigger === 'schedule' ? t('routineWorkspace.triggeredSchedule') : t('routineWorkspace.triggeredManual')}</span>
                  <span style={{ fontSize: 12, color: 'var(--pm-text-faint)' }}>{formatDateTime(selectedRun.startedAt)}</span>
                  <span style={{ flex: 1 }} />
                  {/* A single run's 停止 — the batch parent's counterpart lives
                      in BatchRunView's header. Visible only while the runner
                      owns the loop, which is exactly while the row is
                      'running' (a settled run has no handle to interrupt). */}
                  {selectedRun.status === 'running' && (
                    <Button size="small" icon={<PauseCircleOutlined />} onClick={() => stopRun(selectedRun)}>{t('routineWorkspace.stop')}</Button>
                  )}
                </>
              ) : (
                <span style={{ fontSize: 12, color: 'var(--pm-text-muted)' }}>{t('routineWorkspace.selectRunHint')}</span>
              )}
            </div>
            <RunTranscript
              key={selectedConvId ?? 'none'}
              convId={selectedConvId}
              routine={routine}
              unattended={unattended}
            />
          </>
        )}
      </div>
    </div>
  )
}

interface RunTranscriptProps {
  /** The run's conversation; undefined = nothing inspectable. */
  convId: string | undefined
  /** Owning task (session title + persistence label). */
  routine: Routine | null
  /** True while the runner owns the loop — composer parked, stop hidden. */
  unattended: boolean
}

/** The selected run's conversation: a session-mirror view of the main-hosted
 *  engine plus a composer to continue it. Keyed by conversation id upstream, so
 *  switching runs mounts a fresh mirror instead of leaking the previous
 *  session's transcript. The attach/restore/persist protocol lives in the
 *  shared useHostedAgentSession; this component only adds the run-specific
 *  view (unattended parking, empty hints). */
function RunTranscript({ convId, routine, unattended }: RunTranscriptProps): React.ReactElement {
  const { t } = useTranslation()
  const { settings } = useSettings()
  const title = routine ? t('routineWorkspace.sessionTitle', { name: routine.name }) : t('routineWorkspace.sessionTitleFallback')
  const session = useHostedAgentSession({
    convId: convId ?? null,
    title,
    createOptions: { clientId: 'routine' },
  })
  const isBusy = session.isBusy

  // The composer's model picker is the conversation's OWN choice, not the
  // global default (user 2026-09-27: a run's continuation must show — and
  // switch to — what the run ran with; this picker used to call switchProfile
  // and so moved every NEW conversation's default instead). The runner seeds
  // the row's profile_id at session creation, so a finished batch row shows
  // its run's model here; a conversation that never chose falls back to the
  // global default — the same resolution the engine's effectiveProfileId
  // makes for it. Same fallback shape as the chat's picker (App.tsx
  // effectiveProfileId).
  // Same state shape as useConversationApprovalMode: the state carries its
  // convId and the read is derived — switching runs (same mount, new convId)
  // must not show the previous run's model while the next fetch is in flight;
  // a mismatch reads as "never chose" and the global default stands.
  const [profileState, setProfileState] = useState<{ convId: string | undefined; profileId: string | undefined }>({ convId: undefined, profileId: undefined })
  const convProfileId = profileState.convId === convId ? profileState.profileId : undefined
  useEffect(() => {
    if (!convId) return
    let alive = true
    window.electronAPI.getConversation(convId)
      .then((row) => { if (alive) setProfileState({ convId, profileId: row?.profileId }) })
      .catch(() => { /* unreadable row — the default stands */ })
    return () => { alive = false }
  }, [convId])

  const effectiveProfileId = convProfileId ?? settings.activeProfileId
  const contextLength = settings.profiles.find((p) => p.id === effectiveProfileId)?.contextLength
    ?? settings.profiles[0]?.contextLength ?? 128_000
  // The composer's context ring (chat parity): usage projected past the last
  // compaction pass, against the effective model's window — the conversation's
  // own profile choice (the runner seeds it at session creation), falling back
  // to the global default / any profile / 128K, the same chain App.tsx uses
  // for the main chat. The projection needs the window to price the tail's
  // nano placeholders against a cut target; this host cannot resolve the
  // model's maxTokens, so it passes only the total window (the documented
  // fallback) and draws no input-budget tick — 方案 A. The old 0.60×
  // "merged fit gate" is gone with the four-gate pipeline (epoch, 2026-11-21).
  const contextUsed = useMemo(
    () => projectContextUsed(session.messages, session.lastCompaction, contextLength),
    [session.messages, session.lastCompaction, contextLength],
  )
  // Same session, same ring, same figure as the main chat: a routine run is a
  // main-turn history too, so its cache rate belongs on the tooltip rather than
  // being the one composer in the app that shows only the fill percentage.
  const cacheHit = useMemo(() => sessionCacheHitRate(session.messages), [session.messages])

  const emptyHint = session.restoring
    ? ''
    : unattended && session.messages.length === 0
      ? t('routineWorkspace.waitingOutput')
      : convId ? t('routineWorkspace.noConversationContent') : t('routineWorkspace.noConversation')

  return (
    <>
      <TranscriptView
        messages={session.messages}
        agentStatus={session.agentStatus}
        streamingBlocks={session.streamingBlocks}
        isRequesting={isBusy}
        restoring={session.restoring}
        emptyHint={emptyHint}
        turnIndicator
        onApproveTool={(id, alwaysAllow) => session.engineCall('approveTool', id, alwaysAllow === true)}
        onRejectTool={(id) => session.engineCall('rejectTool', id)}
        onKillTool={(id) => session.engineCall('killTool', id)}
        onRespondToTool={(id, response) => session.engineCall('respondToTool', id, response)}
        onClearError={() => session.engineCall('clearError')}
        onRetry={() => session.engineCall('retryLastTurn')}
      />
      {convId && (
        unattended ? (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, padding: '8px 24px 20px', fontSize: 12, color: 'var(--pm-text-muted)' }}>
            <Spin size="small" />
            {t('routineWorkspace.runningContinuable')}
          </div>
        ) : (
          <div style={{ padding: '8px 24px 20px' }}>
            <InputArea
              layout="inline"
              isRequesting={isBusy}
              isStreaming={isBusy}
              isAwaitingApproval={session.agentStatus.status === 'awaiting_approval'}
              isAwaitingInput={session.agentStatus.status === 'awaiting_user_input'}
              hasMessages={session.messages.length > 0}
              onSendMessage={(content) => session.send(content)}
              onCancel={session.cancel}
              profiles={settings.profiles}
              activeProfileId={convProfileId ?? settings.activeProfileId}
              onSelectProfile={(profileId) => {
                // The conversation's own column — the same two steps the
                // chat's picker makes (column write, then engine refresh) so
                // the next ask runs on the picked model. Optimistic label
                // first; a failed write leaves the label wrong only until the
                // next mount re-reads the row.
                setProfileState({ convId, profileId })
                void window.electronAPI.setConversationProfile(convId, profileId)
                  .then(() => session.refreshOptions())
                  .catch((err) => console.warn('[RunTranscript] model switch failed:', err))
              }}
              features={{ modelPicker: true, authorization: true }}
              approvalMode={session.approvalMode}
              onChangeApprovalMode={session.setApprovalMode}
              contextUsed={contextUsed}
              contextLength={contextLength}
              cacheHit={cacheHit}
              lastCompaction={session.lastCompaction}
            />
          </div>
        )
      )}
    </>
  )
}

// ── Batch run view (PLAN-routine-batch M6, PLAN-batch-resume) ──
// A batch PARENT run's pane: live progress over the per-row table, stop while
// running, 继续 once settled with unfinished rows (same parent — failed /
// skipped / never-attempted rows re-run as new attempts, successes stay),
// and a drill-in — clicking a row swaps the table for that row's
// conversation (the same RunTranscript a single run gets, so a streaming row
// is live here too). Items refresh on the same 3s poll as the runs list; the
// parent row in the middle pane carries `batchProgress` computed main-side
// (folded to each row's LATEST attempt, so a resumed row counts once).

function BatchRunView({ run, routine, onResumed }: { run: RoutineRun; routine: Routine | null; onResumed?: () => void }): React.ReactElement {
  const { t } = useTranslation()
  const { modal } = AntdApp.useApp()
  const [items, setItems] = useState<RoutineRun[]>([])
  const [itemsFetchedAt, setItemsFetchedAt] = useState(0)
  /** The drilled-in row, tagged with the run it belongs to — a run switch
   *  therefore resets the view by derivation, without an effect writing state. */
  const [selection, setSelection] = useState<{ runId: string; itemId: string } | null>(null)

  const openItems = useCallback(async (parentId: string): Promise<void> => {
    const list = await window.electronAPI.routineBatchItems(parentId).catch(() => [] as RoutineRun[])
    setItems(list)
    setItemsFetchedAt(Date.now())
  }, [])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async item load, setState lands after the IPC await
    void openItems(run.id)
  }, [run.id, openItems])

  const running = run.status === 'running'
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => { void openItems(run.id) }, RUNS_POLL_MS)
    return () => clearInterval(timer)
  }, [running, run.id, openItems])

  const selectedChild = selection?.runId === run.id
    ? items.find((i) => i.id === selection.itemId) ?? null
    : null
  const progress = run.batchProgress
  const total = progress?.total ?? run.batch?.totalRows ?? 0
  const settledCount = total - (progress?.running ?? 0)
  const percent = total > 0 ? Math.round((settledCount / total) * 100) : 0
  // Rows resume would pick up: everything that is not a success and not
  // running right now (= total − success − running). Split out only to choose
  // the verb — pure failures read 重试, anything wider reads 续跑.
  const neverRun = Math.max(0, total - (progress?.success ?? 0) - (progress?.failed ?? 0) - (progress?.skipped ?? 0) - (progress?.running ?? 0))
  const unfinished = (progress?.failed ?? 0) + (progress?.skipped ?? 0) + neverRun
  const resumeLabel = (progress?.skipped ?? 0) === 0 && neverRun === 0
    ? t('routineWorkspace.resumeRetry', { rows: progress?.failed ?? 0 })
    : t('routineWorkspace.resumeContinue', { rows: unfinished })

  const stop = (): void => {
    const { title, content } = stopRunConfirm(run, t)
    modal.confirm({
      title,
      content,
      okText: t('routineWorkspace.stop'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        try {
          await stopRoutineRun(run)
        } catch (err) {
          notifyFailure('routine.stopRun', err, t('notify.stopFailed'))
          throw err
        }
        await openItems(run.id)
      },
    })
  }

  /** Continue this parent: unfinished rows re-run as NEW attempt rows under the
   *  SAME batch (the six main-side refusals surface through the catch). The
   *  confirm carries the cost — one fresh conversation per row — like the
   *  start dialog does. */
  const resumeBatch = (): void => {
    if (running || unfinished === 0) return
    modal.confirm({
      title: t('routineWorkspace.resumeTitle'),
      content: t('routineWorkspace.resumeContent', { rows: unfinished }),
      okText: t('routineWorkspace.resumeOk'),
      cancelText: t('common.cancel'),
      onOk: async () => {
        try {
          await window.electronAPI.routineBatchResume(run.id)
          notify.success(t('routineWorkspace.resumed'))
          await openItems(run.id)
          onResumed?.()
        } catch (err) {
          notifyFailure('routine.resumeBatch', err, t('notify.runFailed'))
          throw err
        }
      },
    })
  }

  /** Re-run one failed row with the values it originally ran with (the
   *  snapshot, not the CSV — the file may have changed). It comes back as an
   *  ordinary single run in the history, not a member of this batch. */
  const retryRow = (item: RoutineRun): void => {
    if (!routine) return
    void window.electronAPI.routineRun(routine.id, item.paramsSnapshot)
      .then(() => notify.success(t('routineWorkspace.retried', { row: (item.rowIndex ?? 0) + 1 })))
      .catch((err) => notifyFailure('routine.retryRow', err, t('notify.runFailed')))
  }

  const durationText = (item: RoutineRun): string => {
    if (!item.finishedAt) return '—'
    const seconds = Math.round((Date.parse(item.finishedAt) - Date.parse(item.startedAt)) / 1000)
    return seconds >= 60
      ? t('routineWorkspace.durationMinutesSeconds', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
      : t('routineWorkspace.durationSeconds', { seconds })
  }

  const summaryOf = (item: RoutineRun): string => {
    const params = routine?.params ?? []
    const pairs: string[] = []
    for (const p of params) {
      const value = item.paramsSnapshot?.[p.key]
      if (value) pairs.push(value)
      if (pairs.length >= 2) break
    }
    return pairs.join(' · ')
  }

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      {/* Header — status, batch meta, live progress, and 停止 while running */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '12px 20px', borderBottom: '1px solid var(--pm-border-hairline)' }} data-batch-header>
        {selectedChild ? (
          <Tooltip title={t('routineWorkspace.backToRows')}>
            <Button type="text" size="small" icon={<ArrowLeftOutlined />} onClick={() => setSelection(null)} />
          </Tooltip>
        ) : (
          <RunStatusIcon status={run.status} />
        )}
        <span style={{ fontSize: 12, color: 'var(--pm-text-quiet)' }}>
          {selectedChild
            ? t('routineWorkspace.rowOfCsv', { row: (selectedChild.rowIndex ?? 0) + 1, csv: run.batch?.csvName ?? '' })
            : t('routineWorkspace.batchHeader', {
              csv: run.batch?.csvName ?? '',
              concurrency: run.batch?.concurrency ?? '—',
              timeout:
                // 0 = 永不超时 (2026-11-23)：「0 分钟」会读成反义。
                (run.batch?.timeoutMinutes ?? DEFAULT_BATCH_TIMEOUT_MINUTES) === 0
                  ? t('routineWorkspace.timeoutNever')
                  : t('routineWorkspace.timeoutMinutes', { minutes: run.batch?.timeoutMinutes ?? DEFAULT_BATCH_TIMEOUT_MINUTES }),
            })}
        </span>
        {!selectedChild && total > 0 && (
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }} data-batch-progress>
            <Progress percent={percent} size="small" showInfo={false} style={{ width: 140, margin: 0 }} />
            <span style={{ fontSize: 12, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap' }}>
              {t('routineWorkspace.progressSuccessFailed', { success: progress?.success ?? 0, failed: progress?.failed ?? 0 })}
              {(progress?.skipped ?? 0) > 0 ? t('routineWorkspace.progressSkipped', { skipped: progress!.skipped ?? 0 }) : ''}
              {t('routineWorkspace.progressTotal', { total })}
            </span>
          </span>
        )}
        {!selectedChild && <span style={{ flex: 1 }} />}
        {selectedChild && <span style={{ flex: 1 }} />}
        {!selectedChild && running && (
          <Button size="small" icon={<PauseCircleOutlined />} onClick={stop}>{t('routineWorkspace.stopBatchButton')}</Button>
        )}
        {/* 继续 is the stop button's counterpart: same slot, opposite half of
            the lifecycle — shown only once the batch has settled with rows
            left to run (a fully-successful batch has none and shows nothing,
            which is exactly the main-side 全部行已成功 refusal). */}
        {!selectedChild && !running && total > 0 && unfinished > 0 && (
          <Button size="small" icon={<ReloadOutlined />} onClick={resumeBatch} data-batch-resume>
            {resumeLabel}
          </Button>
        )}
      </div>

      {selectedChild ? (
        <RunTranscript
          key={selectedChild.conversationId ?? 'none'}
          convId={selectedChild.conversationId}
          routine={routine}
          unattended={selectedChild.status === 'running'}
        />
      ) : (
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto', padding: '10px 20px 16px' }} data-batch-items>
          {items.length === 0 && (
            <div style={{ color: 'var(--pm-text-muted)', fontSize: 12, padding: '8px 4px' }}>
              {running ? t('routineWorkspace.dispatching') : t('routineWorkspace.noRows')}
            </div>
          )}
          {items.map((item) => {
            const rowNo = (item.rowIndex ?? 0) + 1
            return (
              <div
                key={item.id}
                className="pane-row"
                style={{ marginBottom: 4, padding: '7px 10px' }}
                onClick={() => item.conversationId && setSelection({ runId: run.id, itemId: item.id })}
                data-batch-row={rowNo}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <RunStatusIcon status={item.status} />
                  <span style={{ fontSize: 13, color: 'var(--pm-ink)', flexShrink: 0 }}>{t('routineWorkspace.rowNumber', { row: rowNo })}</span>
                  <span style={{ fontSize: 12, color: 'var(--pm-text-soft)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                    {summaryOf(item)}
                  </span>
                  {(item.attempts ?? 0) > 1 && (
                    <Tooltip title={t('routineWorkspace.attemptsTooltip')}>
                      <span style={{ fontSize: 11, color: 'var(--pm-text-faint)', flexShrink: 0 }} data-batch-attempts={item.attempts}>
                        {t('routineWorkspace.attempts', { count: item.attempts ?? 0 })}
                      </span>
                    </Tooltip>
                  )}
                  <span style={{ fontSize: 11, color: 'var(--pm-text-faint)', flexShrink: 0 }}>
                    {describeRelativeTimeText(item.startedAt, itemsFetchedAt, t) ?? ''}
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--pm-text-faint)', flexShrink: 0 }}>{durationText(item)}</span>
                  {item.status === 'failed' && (
                    <Tooltip title={t('routineWorkspace.retryRowTooltip')}>
                      <Button
                        className="pane-row-action"
                        type="text"
                        size="small"
                        icon={<ReloadOutlined style={{ fontSize: 12 }} />}
                        onClick={(e) => { e.stopPropagation(); retryRow(item) }}
                      />
                    </Tooltip>
                  )}
                </div>
                {item.error && (
                  <div style={{
                    fontSize: 11, color: 'var(--pm-error)', marginTop: 4,
                    display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden',
                  }}>
                    {item.error}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
