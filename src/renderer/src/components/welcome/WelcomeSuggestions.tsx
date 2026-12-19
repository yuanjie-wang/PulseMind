// ── Welcome cards ──
// The welcome page's proactive band: three cards on one line, each answering a
// different "what next" question — 继续对话 (resume the last conversation),
// 开始任务 (how the last task run went), 知识沉淀 (what just entered the
// knowledge base). Each slice loads independently, so a slow or failed one
// shows a skeleton or its own guidance instead of blanking the band. Starter
// prompts stay underneath and send in one click (2026-11-04 裁定).

import React, { useEffect, useState } from 'react'
import { Button, Tooltip } from 'antd'
import { ArrowRightOutlined, ClockCircleOutlined, DatabaseOutlined, ImportOutlined, MessageOutlined, PlayCircleOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { StarterPrompts } from './StarterPrompts'
import { useRoutineRunNow } from '../routine/RoutineRunModal'
import { Skeleton, SkeletonBar } from '../common/Skeleton'
import { useNavigationStore } from '../../stores/navigationStore'
import { CLOCK_TICK_MS, describeRelativeTimeText } from '../../utils/relative-time'
import { isRunOverdue, pickLatestRun, pickNewestKnowledge, pickNextScheduledRoutine, pickResumeConversation } from '../../utils/welcome-slices'
import type { Routine, RoutineRun, RoutineRunStatus } from '../../../../shared/types/routine'
import type { KnowledgeFile } from '../../../../shared/types/knowledge'
import { useConvLightsStore } from '../../stores/convLightsStore'

// Lazy: describeCron pulls cron-parser + luxon (~87 KB) — not worth paying in
// the main entry chunk for a routine card's meta line.
const CronMeta = React.lazy(() => import('./CronMeta').then((m) => ({ default: m.CronMeta })))

/** Recent runs to inspect — only the newest matters, the rest is slack for filtering. */
const RUN_FETCH_LIMIT = 5

// The values ride the theme sheet (PLAN-dark-mode M3/T1), light byte-identical.
const LINE_CLAMP: React.CSSProperties = {
  display: '-webkit-box',
  WebkitLineClamp: 2,
  WebkitBoxOrient: 'vertical',
  overflow: 'hidden',
} /** Relative stamp for a card's meta line, or null when the stamp is unusable. */
function relativeText(timestamp: string | null | undefined, now: number, t: (p: string, v?: Record<string, string | number>) => string): string | null {
  return describeRelativeTimeText(timestamp ?? undefined, now, t)
}

/** Short human text for a future stamp: 今天/明天 HH:mm, else M/D HH:mm. */
function nextRunText(nextRunAt: string | undefined, t: (path: string, values?: Record<string, string | number>) => string): string | null {
  if (!nextRunAt) return null
  const at = new Date(nextRunAt)
  if (Number.isNaN(at.getTime())) return null
  const hm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startOfDay(at) - startOfDay(new Date())) / 86_400_000)
  if (diffDays === 0) return t('welcome.runToday', { time: hm })
  if (diffDays === 1) return t('welcome.runTomorrow', { time: hm })
  return `${at.getMonth() + 1}/${at.getDate()} ${hm}`
}

const RUN_STATUS_COLOR: Record<RoutineRunStatus, string> = {
  success: 'var(--pm-success)',
  failed: 'var(--pm-error)',
  running: 'var(--pm-link)',
  skipped: 'var(--pm-text-muted)',
  // Batch parents only — amber, matching the workspace's 部分成功 glyph.
  partial: '#faad14',
}

// ── Card frame ──

/**
 * One card in a shared frame: a small label row (with room for a status or
 * action on the right) above a free-form body. A card with `onClick` becomes
 * a real button — pointer plus Enter/Space — so the whole surface is the hit
 * target rather than a trailing arrow.
 */
export function CardShell({
  icon,
  label,
  onClick,
  badge,
  flush,
  children,
}: {
  icon: React.ReactNode
  label: string
  onClick?: () => void
  badge?: React.ReactNode
  /** 右 padding 收零：内容区（如带滚动条的列表）贴住卡右缘，滚动条不再隔
   *  着 20px 内缩悬空；行 hover 也随之通到边缘（flush 通栏观感）。 */
  flush?: boolean
  children: React.ReactNode
}): React.ReactElement {
  const activate = onClick
  // 玻璃面随平台走（配方与平台判定见 glassSurface 一节）；探测只订阅共享
  // promise，实例各自挂 useState 是为了探测返回后本卡重渲染。
  const [isWin, setIsWin] = useState(false)
  useEffect(() => {
    let mounted = true
    isWindows().then((v) => {
      if (mounted) setIsWin(v)
    })
    return () => {
      mounted = false
    }
  }, [])
  return (
    <div
      className={activate ? 'pm-welcome-card pm-welcome-card--interactive' : 'pm-welcome-card'}
      role={activate ? 'button' : undefined}
      tabIndex={activate ? 0 : undefined}
      onClick={activate}
      onKeyDown={(e) => {
        if (!activate || (e.key !== 'Enter' && e.key !== ' ')) return
        e.preventDefault()
        activate()
      }}
      style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        ...glassSurface(isWin),
        borderRadius: 16,
        padding: flush ? '18px 0 16px 20px' : '18px 20px 16px',
        textAlign: 'left',
        userSelect: 'none',
        cursor: activate ? 'pointer' : 'default',
        transition: 'transform 0.16s ease, box-shadow 0.16s ease',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, fontWeight: 600, color: 'var(--pm-text-muted)' }}>
        <span style={{ fontSize: 13, display: 'inline-flex' }}>{icon}</span>
        <span>{label}</span>
        <span style={{ flex: 1 }} />
        {badge}
      </div>
      {children}
    </div>
  )
}

/** Card body: a one-line headline, an optional clamped second line, and a meta line. */
function CardBody({
  headline,
  detail,
  meta,
  muted = false,
}: {
  headline: string
  detail?: string | null
  meta?: React.ReactNode
  muted?: boolean
}): React.ReactElement {
  return (
    <>
      <div
        style={{
          fontSize: 16,
          fontWeight: 600,
          lineHeight: '22px',
          color: muted ? 'var(--pm-text-muted)' : 'var(--pm-text-strong)',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {headline}
      </div>
      <div style={{ ...LINE_CLAMP, flex: 1, fontSize: 13, lineHeight: '19px', color: muted ? 'var(--pm-text-haze)' : 'var(--pm-text-quiet)', minHeight: 38 }}>
        {detail}
      </div>
      {meta && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--pm-text-soft)' }}>
          <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{meta}</span>
          {!muted && <ArrowRightOutlined className="pm-welcome-card-arrow" style={{ fontSize: 11, flexShrink: 0 }} />}
        </div>
      )}
    </>
  )
}

// ── 玻璃卡面：配方与平台探测住在 ./glass（三卡、骨架卡、项目卡共用）──
// hover 反馈只剩 CSS 类上的上浮：enter/leave 换底会把玻璃当场改成不透明灰。
import { glassSurface, isWindows } from './glass'

/** Loading placeholder shaped like a card, so the band doesn't jump when data
 *  lands — composed from the shared Skeleton (the app's one bar recipe). */
function SkeletonCard(): React.ReactElement {
  const [isWin, setIsWin] = useState(false)
  useEffect(() => {
    let mounted = true
    isWindows().then((v) => {
      if (mounted) setIsWin(v)
    })
    return () => {
      mounted = false
    }
  }, [])
  return (
    <Skeleton
      label="正在加载"
      style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        ...glassSurface(isWin),
        borderRadius: 16,
        padding: '18px 20px 16px',
        animation: 'pm-welcome-card-in 0.18s ease-out',
      }}
    >
      <SkeletonBar width={64} height={12} />
      <SkeletonBar height={14} />
      <SkeletonBar width="72%" height={14} />
      <div style={{ flex: 1 }} />
      <SkeletonBar width={92} height={12} />
    </Skeleton>
  )
}

// ── Slices ──

/** The newest non-empty conversation plus the user's last input in it. */
interface ChatSlice {
  key: string
  title: string
  updatedAt?: string
  quote: string | null
}

export function WelcomeSuggestions({
  onOpenConversation,
  onStarterSend,
}: {
  onOpenConversation: (key: string) => void
  /** 试试 chips 的发送通道（2026-11-04 裁定：点一下即发送）。缺省 = 整行不渲染。 */
  onStarterSend?: (text: string) => void
}): React.ReactElement {
  const { t } = useTranslation()
  // 卡片徽章的 running 灯自 store 订阅（布尔 selector）：只有该会话的灯翻转
  // 才触发本组件重渲染，其余灯变化不经过这里（convLights props 时代会整树
  // 重渲染）。

  const [now, setNow] = useState(() => Date.now())
  // undefined = still loading, null = nothing to suggest; the two render differently.
  const [chat, setChat] = useState<ChatSlice | null | undefined>(undefined)
  const [routines, setRoutines] = useState<Routine[] | null | undefined>(undefined)
  const [runs, setRuns] = useState<RoutineRun[]>([])
  const [knowledge, setKnowledge] = useState<KnowledgeFile[] | null | undefined>(undefined)
  const chatLight = useConvLightsStore((s) => s.convLights[chat?.key ?? ''])

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  // Chat slice: the sidebar's list has no message count, and an empty
  // conversation has no "last thing you said" to resume into, so the richer
  // index decides which conversation the card offers.
  useEffect(() => {
    let cancelled = false
    window.electronAPI
      .listConversations()
      .then((list) => {
        const latest = pickResumeConversation(list)
        if (!latest) {
          if (!cancelled) setChat(null)
          return
        }
        if (!cancelled) setChat({ key: latest.id, title: latest.title, updatedAt: latest.updatedAt, quote: null })
        window.electronAPI
          .getConversationLastUserMessage(latest.id)
          .then((quote) => {
            if (!cancelled) setChat((prev) => (prev ? { ...prev, quote } : prev))
          })
          .catch(() => {
            /* the card still works without the quote */
          })
      })
      .catch(() => {
        if (!cancelled) setChat(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    Promise.all([window.electronAPI.routineList(), window.electronAPI.routineRuns(undefined, RUN_FETCH_LIMIT)])
      .then(([list, runList]) => {
        if (cancelled) return
        setRoutines(list)
        setRuns(runList)
      })
      .catch(() => {
        if (!cancelled) setRoutines(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    window.electronAPI
      .knowledgeListFiles()
      .then((files) => {
        if (!cancelled) setKnowledge(files)
      })
      .catch(() => {
        if (!cancelled) setKnowledge(null)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 立即运行 via the shared entry (RoutineRunModal): params → fill-in dialog,
  // none → straight away. No history jump here — the card's own slice refreshes.
  const { runNow, modal: runModal } = useRoutineRunNow()

  const starters = [t('welcome.starter1'), t('welcome.starter2'), t('welcome.starter3')]

  return (
    <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 14 }}>
      {/* The card badge's pulse keyframes live here (they used to be borrowed from
          ConversationRows' style block, which no longer defines them). */}
      <style>{`
        @keyframes ant-status-processing { 0% { transform: scale(0.8); opacity: 0.5; } 100% { transform: scale(2.4); opacity: 0; } }
        /* The card mounts when its slice lands: one short rise reads as the
           skeleton resolving into content, without a looping shimmer. */
        @keyframes pm-welcome-card-in { from { opacity: 0; transform: translateY(3px); } }
        .pm-welcome-card { animation: pm-welcome-card-in 0.18s ease-out; }
        .pm-welcome-card-arrow { transition: transform 0.16s ease; }
        .pm-welcome-card--interactive:hover .pm-welcome-card-arrow,
        .pm-welcome-card--interactive:focus-visible .pm-welcome-card-arrow { transform: translateX(2px); }
        .pm-welcome-card--interactive:hover,
        .pm-welcome-card--interactive:focus-visible { transform: translateY(-2px); }
      `}</style>
      {runModal}
      <div style={{ display: 'flex', gap: 14, alignItems: 'stretch', minHeight: 158 }}>
        <ChatCard chat={chat} now={now} running={chatLight === 'running'} onOpenConversation={onOpenConversation} />
        <RoutineCard routines={routines} runs={runs} now={now} onRunNow={runNow} />
        <KnowledgeCard files={knowledge} now={now} />
      </div>

      {/* Starter prompts: one click sends the question (2026-11-04 裁定). */}
      <StarterPrompts labels={starters} onSend={onStarterSend} />
    </div>
  )
}

// ── 继续对话 ──

function ChatCard({
  chat,
  now,
  running,
  onOpenConversation,
}: {
  chat: ChatSlice | null | undefined
  now: number
  running: boolean
  onOpenConversation: (key: string) => void
}): React.ReactElement | null {
  const { t } = useTranslation()

  if (chat === undefined) return <SkeletonCard />
  // Nothing to resume: the composer and starter prompts already say "start here".
  if (!chat) return null

  const elapsed = relativeText(chat.updatedAt, now, t)

  return (
    <CardShell
      icon={<MessageOutlined />}
      label={t('welcome.cardChat')}
      onClick={() => onOpenConversation(chat.key)}
      badge={
        running ? (
          <span
            style={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              background: 'var(--pm-link)',
              animation: 'ant-status-processing 1.2s infinite ease-in-out',
            }}
          />
        ) : undefined
      }
    >
      <CardBody headline={chat.title} detail={chat.quote ? t('welcome.lastYouSaid', { text: chat.quote }) : null} meta={elapsed} />
    </CardShell>
  )
}

// ── 开始任务 ──

type RoutineRunLike = Pick<RoutineRun, 'routineId' | 'conversationId' | 'status' | 'startedAt' | 'error'>

function RoutineCard({
  routines,
  runs,
  now,
  onRunNow,
}: {
  routines: Routine[] | null | undefined
  runs: RoutineRunLike[]
  now: number
  onRunNow: (routine: Routine) => void
}): React.ReactElement {
  const { t } = useTranslation()
  const navigate = useNavigationStore((s) => s.navigate)

  if (routines === undefined) return <SkeletonCard />

  const goRoutines = (): void => {
    navigate({ kind: 'routines' })
  }
  /** Latest run exists → the run-history workspace for its task (the newest
   *  run is preselected and streams live when still running). */
  const goRunHistory = (routineId: string): void => {
    navigate({ kind: 'routines', runHistoryOf: routineId })
  }
  const goRoutinesLink = (
    <a onClick={goRoutines} style={{ cursor: 'pointer' }}>
      {t('welcome.createRoutine')}
    </a>
  )
  if (routines === null || routines.length === 0) {
    return (
      <CardShell icon={<ClockCircleOutlined />} label={t('welcome.cardRoutine')}>
        <CardBody headline={t('welcome.noRoutinesTitle')} detail={t('welcome.noRoutinesHint')} muted />
        <div style={{ fontSize: 12 }}>{goRoutinesLink}</div>
      </CardShell>
    )
  }

  const latestRun = pickLatestRun(runs)
  const runRoutine = latestRun ? routines.find((r) => r.id === latestRun.routineId) : undefined
  if (latestRun && runRoutine) {
    const when = relativeText(latestRun.startedAt, now, t)
    return (
      <CardShell
        icon={<ClockCircleOutlined />}
        label={t('welcome.cardRoutine')}
        onClick={() => goRunHistory(latestRun.routineId)}
        badge={
          <>
            <RunStatusBadge status={latestRun.status} />
            <RunNowButton routine={runRoutine} onRunNow={onRunNow} />
          </>
        }
      >
        <CardBody headline={`${runRoutine.icon ? `${runRoutine.icon} ` : ''}${runRoutine.name}`} detail={runResultText(latestRun, t)} meta={when} />
      </CardShell>
    )
  }

  // No history yet: surface the next scheduled routine (or the first one to run by hand).
  const scheduled = pickNextScheduledRoutine(routines)
  const routine = scheduled ?? routines.find((r) => r.enabled) ?? routines[0]
  const overdue = isRunOverdue(scheduled?.nextRunAt, now)
  const nextRun = scheduled ? nextRunText(scheduled.nextRunAt, t) : null
  return (
    <CardShell
      icon={<ClockCircleOutlined />}
      label={t('welcome.cardRoutine')}
      onClick={goRoutines}
      badge={
        <>
          {overdue && <span style={{ color: RUN_STATUS_COLOR.running }}>{t('welcome.dueRun')}</span>}
          {routine.enabled && <RunNowButton routine={routine} onRunNow={onRunNow} />}
        </>
      }
    >
      <CardBody
        headline={`${routine.icon ? `${routine.icon} ` : ''}${routine.name}`}
        detail={scheduled && nextRun ? t('welcome.nextRun', { when: nextRun }) : t('welcome.manualOnly')}
        meta={
          scheduled ? (
            <React.Suspense fallback={null}>
              <CronMeta cron={scheduled.schedule!.cron} />
            </React.Suspense>
          ) : null
        }
      />
    </CardShell>
  )
}

/** Status word for a finished/running run, coloured by outcome. */
function RunStatusBadge({ status }: { status: RoutineRunStatus }): React.ReactElement {
  const { t } = useTranslation()
  return <span style={{ color: RUN_STATUS_COLOR[status] }}>{t(`welcome.runStatus.${status}`)}</span>
}

/** One sentence of what happened, or what the failure was. */
function runResultText(run: RoutineRunLike, t: (p: string, v?: Record<string, string | number>) => string): string {
  if (run.status === 'failed') return t('welcome.runResultFail', { error: run.error || t('welcome.runResultFailedShort') })
  if (run.status === 'success') return t('welcome.runResultOk')
  if (run.status === 'running') return t('welcome.runResultRunning')
  return t('welcome.runResultSkipped')
}

/** Secondary action: start this routine now, without leaving the welcome page. */
function RunNowButton({ routine, onRunNow }: { routine: Routine; onRunNow: (routine: Routine) => void }): React.ReactElement {
  const { t } = useTranslation()
  const label = t('welcome.runNow')
  return (
    <Tooltip title={label}>
      <Button
        type="text"
        size="small"
        aria-label={label}
        icon={<PlayCircleOutlined />}
        style={{ width: 22, height: 22, minWidth: 22, padding: 0, color: 'var(--pm-text-muted)', fontSize: 13 }}
        onClick={(e) => {
          e.stopPropagation()
          onRunNow(routine)
        }}
      />
    </Tooltip>
  )
}

// ── 知识沉淀 ──

function KnowledgeCard({ files, now }: { files: KnowledgeFile[] | null | undefined; now: number }): React.ReactElement {
  const { t } = useTranslation()
  const navigate = useNavigationStore((s) => s.navigate)

  if (files === undefined) return <SkeletonCard />
  const newest = files ? pickNewestKnowledge(files) : null
  if (!newest) {
    return (
      <CardShell icon={<DatabaseOutlined />} label={t('welcome.cardKnowledge')}>
        <CardBody headline={t('welcome.noKnowledgeTitle')} detail={t('welcome.noKnowledgeHint')} muted />
        <div style={{ fontSize: 12 }}>
          <a onClick={() => navigate({ kind: 'knowledge' })} style={{ cursor: 'pointer' }}>
            <ImportOutlined /> {t('welcome.goImport')}
          </a>
        </div>
      </CardShell>
    )
  }

  const wikiCount = newest.wikiOutputs?.length ?? 0
  const detail = newest.status === 'compiled' ? t('welcome.knowledgeCompiled', { count: wikiCount }) : t('welcome.knowledgePending')
  const source = t(`welcome.source.${newest.sourceType}`)
  const elapsed = relativeText(newest.createdAt, now, t)

  return (
    <CardShell icon={<DatabaseOutlined />} label={t('welcome.cardKnowledge')} onClick={() => navigate({ kind: 'knowledge' })}>
      <CardBody headline={newest.title} detail={detail} meta={elapsed ? `${source} · ${elapsed}` : source} />
    </CardShell>
  )
}
