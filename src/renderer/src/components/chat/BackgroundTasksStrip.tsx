/**
 * 后台任务悬浮条（PLAN-background-tasks D + subagent-unification M3）。
 *
 * 有后台进程/后台子代理/后台计划在跑时，悬浮 Composer 上方（navTopSlot，计划
 * 条同槽）出一条「后台任务 N」药丸：
 *  - exec 行读 useBackgroundTasksStore.byConversation（useConversationEngine
 *    的 event fold 写入——tool_status diff 带 backgroundPid 时 upsert、exit
 *    事件 remove），悬停向上展开输出卡：执行过程 = execLogs(pid) 的输出尾
 *    4KB，展开期间 1.2s 轮询。
 *  - 后台子代理/计划行读 agentsByConversation（同一 store；主进程
 *    background_agents 事件在挂载的会话事件订阅里折入，activateEngine 时拉
 *    一次 getBackgroundAgentTasks 播种）。行内展示类型、实时进度、已运行
 *    时长，可打开子代理会话或取消。
 * 任务退出/结算后行即消失——结果汇报走转录的系统行 + 模型回复，条子只管
 * 「还在跑的」。
 *
 * 只列**本会话**的 exec/subagent 任务（2026-11-09 用户实锤「后台任务跨会话了」）：
 * store 按 conversationId 键控，读侧同键取行——别的会话在跑什么不进本对话的条子。
 * 工作区代码索引构建（2027-01-02）是项目级而非会话级，单独住在全局切片
 * indexTasks 里，由 useCodeIndexTaskPolling 喂行，任何会话的条子都能看到。
 *
 * 组件自订阅 store，不占 navTopSlot 的 memo 依赖（「topSlot 引用稳定」契约，
 * ChatView 注释）——store 变化只重渲染本组件，InputArea 的 memo 不被击穿。
 */
import { useEffect, useRef, useState } from 'react'
import { ExclamationCircleOutlined, EyeOutlined, LoadingOutlined } from '@ant-design/icons'
import { Tooltip } from 'antd'
import {
  useBackgroundTasksStore,
  backgroundTaskLabelFromList,
  type BackgroundTaskRow,
  type BackgroundAgentTaskRow,
  type CodeIndexTaskRow,
} from '../../stores/backgroundTasksStore'
import { isRunningIndexTask } from './code-index-task-model'
import { useTranslation } from '../../i18n/useTranslation'
import { formatDurationHms } from '../../../../shared/ui/message-stats'
import { COMPOSER_MAX_WIDTH } from './Composer'

const OUTPUT_TAIL_BYTES = 4096
const POLL_MS = 1200
/** 悬停展开的防抖：进入 120ms 才展开（扫过的指针不弹卡）、离开 250ms 才收
 *  （指针移进展开卡的路程不收卡）。 */
const OPEN_DELAY_MS = 120
const CLOSE_DELAY_MS = 250

const agentTaskIsActive = (row: BackgroundAgentTaskRow): boolean =>
  row.status === 'queued' || row.status === 'running'

/** One task row inside the expanded card: the label plus its live output
 *  tail. Polls while mounted — the parent only mounts rows while expanded. */
function TaskRow({ row }: { row: BackgroundTaskRow }) {
  const { t } = useTranslation()
  const [output, setOutput] = useState<string>('')
  useEffect(() => {
    let alive = true
    const pull = async () => {
      try {
        const tail = await window.electronAPI.execLogs(row.pid, OUTPUT_TAIL_BYTES)
        if (alive) setOutput(tail ?? '')
      } catch {
        /* 进程已退/旧宿主没有该 API — 保留上次读到的一半 */
      }
    }
    void pull()
    const timer = setInterval(pull, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [row.pid])
  return (
    <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--pm-separator-faint)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <LoadingOutlined spin style={{ fontSize: 11, color: 'var(--pm-link)', flexShrink: 0 }} />
        <span
          title={row.label}
          style={{ fontSize: 12, color: 'var(--pm-text-strong)', fontFamily: 'monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {row.label}
        </span>
      </div>
      {output ? (
        <pre
          style={{
            margin: '6px 0 0',
            padding: 0,
            fontSize: 11,
            lineHeight: 1.5,
            fontFamily: 'monospace',
            color: 'var(--pm-text-muted)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            maxHeight: 160,
            overflowY: 'auto',
          }}
        >
          {output}
        </pre>
      ) : (
        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--pm-text-faint)' }}>{t('background.noOutput')}</div>
      )}
    </div>
  )
}

/** Ticking clock for a live agent row; stops when the row settles/unmounts. */
function useElapsedNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

/** One ledger-backed background sub-agent / plan row (M3): kind, title, live
 *  progress, elapsed time, open-session drill-in and cancel — same hover-card
 *  surface as exec tasks, with progress replacing the terminal tail. */
function AgentTaskRowView({
  row,
  onCancel,
  onOpen,
}: {
  row: BackgroundAgentTaskRow
  onCancel: (id: string) => void
  onOpen?: (subConvId: string, title: string) => void
}) {
  const { t, locale } = useTranslation()
  const active = agentTaskIsActive(row)
  const now = useElapsedNow(active)
  const progress = typeof row.result?.progress === 'string' ? row.result.progress.trim() : ''
  const startMs = row.createdAt ? Date.parse(row.createdAt) : NaN
  const elapsed = Number.isFinite(startMs)
    ? formatDurationHms(Math.max(0, now - startMs), locale === 'en' ? 'en' : 'zh')
    : ''
  const kindLabel = row.kind === 'plan'
    ? t('background.kindPlan')
    : row.kind === 'plan-node'
      ? t('background.kindPlanNode')
      : t('background.kindSubagent')
  const canOpen = !!onOpen && !!row.subConversationId
  const planProgress = row.kind === 'plan' && /^\d+\/\d+$/.test(progress)
    ? (() => {
        const [doneStr, totalStr] = progress.split('/')
        const done = Number(doneStr)
        const total = Number(totalStr)
        return Number.isFinite(total) && total > 0 && Number.isFinite(done)
          ? Math.max(0, Math.min(100, Math.round((done / total) * 100)))
          : null
      })()
    : null
  const detailText = planProgress == null ? progress : ''
  return (
    <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--pm-separator-faint)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        <LoadingOutlined spin={active} style={{ fontSize: 11, color: 'var(--pm-link)', flexShrink: 0 }} />
        <span
          style={{
            fontSize: 11,
            lineHeight: '16px',
            padding: '0 5px',
            borderRadius: 4,
            background: 'var(--pm-fill-hover)',
            color: 'var(--pm-text-quiet)',
            flexShrink: 0,
            whiteSpace: 'nowrap',
          }}
        >
          {kindLabel}
        </span>
        <span
          title={row.title}
          style={{ flex: 1, minWidth: 0, fontSize: 12, color: 'var(--pm-text-strong)', fontFamily: 'monospace', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        >
          {row.title}
        </span>
        {elapsed && (
          <span
            title={t('background.elapsed', { time: elapsed })}
            style={{ fontSize: 11, color: 'var(--pm-text-faint)', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}
          >
            {elapsed}
          </span>
        )}
        <span style={{ fontSize: 11, color: 'var(--pm-text-muted)', flexShrink: 0 }}>
          {row.status}{planProgress != null ? ` · ${progress}` : ''}
        </span>
        {canOpen && (
          <Tooltip title={t('background.viewSession')}>
            <button
              type="button"
              data-open-subagent-task={row.subConversationId}
              aria-label={t('background.viewSession')}
              onClick={() => onOpen!(row.subConversationId!, row.title)}
              style={{
                border: '1px solid var(--pm-pop-border)',
                background: 'transparent',
                color: 'var(--pm-text-body)',
                borderRadius: 6,
                fontSize: 11,
                lineHeight: '16px',
                padding: '2px 5px',
                cursor: 'pointer',
                flexShrink: 0,
                display: 'inline-flex',
                alignItems: 'center',
              }}
            >
              <EyeOutlined style={{ fontSize: 12 }} />
            </button>
          </Tooltip>
        )}
        <button
          type="button"
          onClick={() => onCancel(row.id)}
          style={{
            border: '1px solid var(--pm-pop-border)',
            background: 'transparent',
            color: 'var(--pm-text-body)',
            borderRadius: 6,
            fontSize: 11,
            padding: '2px 7px',
            cursor: 'pointer',
            flexShrink: 0,
          }}
        >
          {t('background.cancel')}
        </button>
      </div>
      {planProgress != null && (
        <div style={{ marginTop: 6, height: 4, borderRadius: 2, background: 'var(--pm-fill-hover)', overflow: 'hidden' }}>
          <div style={{ width: `${planProgress}%`, height: '100%', background: 'var(--pm-link)', transition: 'width 0.2s ease' }} />
        </div>
      )}
      {detailText ? (
        <pre
          style={{
            margin: '6px 0 0',
            padding: 0,
            fontSize: 11,
            lineHeight: 1.5,
            fontFamily: 'monospace',
            color: 'var(--pm-text-muted)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            maxHeight: 120,
            overflowY: 'auto',
          }}
        >
          {detailText}
        </pre>
      ) : planProgress == null ? (
        <div style={{ marginTop: 4, fontSize: 11, color: 'var(--pm-text-faint)' }}>{t('background.noOutput')}</div>
      ) : null}
    </div>
  )
}

/** One workspace index-build row (2027-01-02): the progress that used to live
 *  in the workspace tab-strip badge now rides the same floating background-task
 *  card as exec and sub-agent rows — visible from any conversation. Scanning
 *  shows phase + file counts (and a progress bar while parsing), error shows
 *  the failure. Ready indexes (even with coverage caveats) disappear: only
 *  live tasks belong in this strip. */
function IndexTaskRowView({ row }: { row: CodeIndexTaskRow }) {
  const { t } = useTranslation()
  const phase = row.scanPhase ?? 'walking'
  const statusText =
    row.state === 'error'
      ? t('codeIndex.indexFailed')
      : phase === 'walking'
        ? t('codeIndex.indexing')
        : phase === 'resolving'
          ? t('codeIndex.indexingDeps')
          : t('codeIndex.indexingProgress', { done: row.filesDone ?? 0, total: row.filesTotal ?? 0 })
  const progress =
    row.state === 'scanning' && phase === 'scanning' && (row.filesTotal ?? 0) > 0
      ? Math.max(0, Math.min(100, Math.round(((row.filesDone ?? 0) / (row.filesTotal ?? 1)) * 100)))
      : null
  const lines: string[] = []
  if (row.state === 'scanning') {
    if (phase === 'walking') lines.push(t('codeIndex.tooltipDetailWalking'))
    else if (phase === 'resolving') lines.push(t('codeIndex.tooltipDetailResolving'))
    if (row.currentFile) lines.push(t('codeIndex.tooltipCurrent', { file: row.currentFile }))
  } else {
    lines.push(t('codeIndex.tooltipError', { error: row.error ?? '' }))
  }
  const iconColor = row.state === 'error' ? 'var(--pm-error)' : 'var(--pm-link)'
  return (
    <div data-pm-index-task={row.state} style={{ padding: '8px 12px', borderBottom: '1px solid var(--pm-separator-faint)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
        {row.state === 'scanning' ? (
          <LoadingOutlined spin style={{ fontSize: 11, color: iconColor, flexShrink: 0 }} />
        ) : (
          <ExclamationCircleOutlined style={{ fontSize: 11, color: iconColor, flexShrink: 0 }} />
        )}
        <span
          style={{
            fontSize: 11,
            lineHeight: '16px',
            padding: '0 5px',
            borderRadius: 4,
            background: 'var(--pm-fill-hover)',
            color: 'var(--pm-text-quiet)',
            flexShrink: 0,
            whiteSpace: 'nowrap',
          }}
        >
          {t('codeIndex.taskKind')}
        </span>
        <span
          title={row.root}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 12,
            color: 'var(--pm-text-strong)',
            fontFamily: 'monospace',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
          }}
        >
          {row.label}
        </span>
        <span style={{ fontSize: 11, color: row.state === 'error' ? 'var(--pm-error)' : 'var(--pm-text-muted)', flexShrink: 0 }}>
          {statusText}
        </span>
      </div>
      {progress != null && (
        <div style={{ marginTop: 6, height: 4, borderRadius: 2, background: 'var(--pm-fill-hover)', overflow: 'hidden' }}>
          <div style={{ width: `${progress}%`, height: '100%', background: 'var(--pm-link)', transition: 'width 0.2s ease' }} />
        </div>
      )}
      {lines.map((line, i) => (
        <div key={i} style={{ marginTop: i === 0 ? 4 : 2, fontSize: 11, color: 'var(--pm-text-faint)' }}>
          {line}
        </div>
      ))}
    </div>
  )
}

/** 无任务时的稳定空引用：selector 查无此键时不能现造 `[]`——zustand 的快照
 *  比较按引用，每次新数组等于永远「变了」。 */
const EMPTY_ROWS: BackgroundTaskRow[] = []
const EMPTY_AGENT_ROWS: BackgroundAgentTaskRow[] = []

export function BackgroundTasksStrip({
  conversationId,
  onOpenSubAgent,
}: {
  conversationId?: string
  onOpenSubAgent?: (subConvId: string, title: string) => void
}) {
  // 本会话的行（store 按 conversationId 键控，读侧同键——2026-11-09 用户实锤
  // 「后台任务跨会话了」：全量摊平曾把别的会话的任务搬进本对话）。selector
  // 返回 store 里的数组引用，别会话的增删换的是别的键，本组件不随之重渲染。
  const ownRows = useBackgroundTasksStore((s) => (conversationId ? s.byConversation[conversationId] : undefined))
  const rows = ownRows ?? EMPTY_ROWS
  const ownAgentTasks = useBackgroundTasksStore((s) => (conversationId ? s.agentsByConversation[conversationId] : undefined))
  const agentTasks = ownAgentTasks ?? EMPTY_AGENT_ROWS
  // Workspace index builds are project-scoped (not per conversation): one
  // global slice shared by every strip. Scanning rows count as running tasks;
  // error rows surface a failure pill without inflating the running count.
  const indexTasks = useBackgroundTasksStore((s) => s.indexTasks)
  const runningIndexCount = indexTasks.filter(isRunningIndexTask).length
  const hasFailedIndex = indexTasks.some((r) => r.state === 'error')
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const openTimer = useRef<ReturnType<typeof setTimeout>>()
  const closeTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(
    () => () => {
      clearTimeout(openTimer.current)
      clearTimeout(closeTimer.current)
    },
    [],
  )
  // 重载播种（2026-12-29，Windows 实报「卡片回执在、悬浮条永远不出现」的
  // 重开面）：行原本只活在窗口内存 + 实时事件里，tool_status diff 对每块只
  // 发一次——重开/重载后的窗口永远等不到已跑任务的补发。挂载/换会话时向
  // 主进程拉一次 ownership 表（engineCall getBackgroundTasks），alive 行
  // upsert 回 store；死任务不上条（条子只管「还在跑的」，结果走转录系统行）。
  // 只播种不清理：本窗口 store 里若已有同 pid 行（事件先到），upsert 幂等。
  useEffect(() => {
    if (!conversationId) return
    let cancelled = false
    void window.electronAPI
      .agentSessionEngineCall(conversationId, 'getBackgroundTasks', [])
      .then((rows) => {
        if (cancelled || !Array.isArray(rows)) return
        for (const r of rows as Array<{ pid?: number; name?: string; alive?: boolean; startedAt?: number }>) {
          if (!r.alive || typeof r.pid !== 'number' || r.pid <= 0) continue
          useBackgroundTasksStore.getState().upsert(conversationId, {
            pid: r.pid,
            label: backgroundTaskLabelFromList(String(r.name || `pid=${r.pid}`)),
            startedAt: typeof r.startedAt === 'number' ? r.startedAt : Date.now(),
          })
        }
      })
      .catch(() => {
        /* 无活会话 / 旧宿主没有该方法 — 条子保持现状 */
      })
    return () => {
      cancelled = true
    }
  }, [conversationId])
  // M3 background agent/plan ledger rows: the live snapshot is folded into
  // the store by useConversationEngine's global session-event subscription;
  // this pull is the mount/switch safety net (and the post-cancel refresh for
  // older hosts whose event may race the invoke).
  const refreshAgentTasks = useRef<() => void>(() => {})
  useEffect(() => {
    if (!conversationId) return
    let cancelled = false
    const pull = () => {
      void window.electronAPI
        .agentSessionEngineCall(conversationId, 'getBackgroundAgentTasks', [])
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return
          useBackgroundTasksStore.getState().setAgentTasks(conversationId, list as BackgroundAgentTaskRow[])
        })
        .catch(() => { /* no live session / old host */ })
    }
    refreshAgentTasks.current = pull
    pull()
    return () => {
      cancelled = true
      refreshAgentTasks.current = () => {}
    }
  }, [conversationId])

  // 最后一个任务退出时展开态一并复位（React 认可的「渲染期调整派生态」模式，
  // 非 effect）：条子空了返回 null，但挂载仍在——不复位的话下一个任务出现时
  // 会带着上一轮的展开态凭空弹卡。emptyLatch 防住复位 setState 在空态上的
  // 逐帧重放。
  const [emptyLatch, setEmptyLatch] = useState(true)
  const totalCount = rows.length + agentTasks.length + runningIndexCount
  const hasAnything = totalCount > 0 || hasFailedIndex
  if (!hasAnything) {
    if (!emptyLatch) {
      setEmptyLatch(true)
      setExpanded(false)
    }
    return null
  }
  if (emptyLatch) setEmptyLatch(false)

  const arm = (fn: () => void, ms: number) => {
    clearTimeout(openTimer.current)
    clearTimeout(closeTimer.current)
    return setTimeout(fn, ms)
  }

  return (
    <div
      data-pm-background-tasks=""
      // 左对齐 = 输入卡左缘（2026-11-08 用户裁定「和消息输入区的左侧对齐」）：
      // navTopSlot 槽横跨 Composer 根（floating 1000px 居中），卡本身帽宽
      // COMPOSER_MAX_WIDTH=952 再居中——条子盒收到同一帽宽再 margin auto，
      // 盒左缘即卡左缘（MessageNavControls 的卡框同一套数学）；圆钮留在
      // 中位互不占位。
      // 透明于指针（2026-11-10 用户实锤「后台任务悬浮气泡和回到底部按钮冲突」）：
      // 本盒是全卡宽的对齐框、zIndex 100 又压过导航根的 z-auto——不吃指针的
      // 话，药丸右侧那截透明带正盖住居中的【回到底部】圆钮：悬停中位 120ms
      // 就弹卡、点击被吞。可见件（药丸/展开卡）各自恢复可点，悬停开卡的
      // onMouseEnter/Leave 留在本框上不受影响——React 合成 enter/leave 沿
      // 祖先链派发，真实 hover 落在 auto 子件上外框照样收到。
      style={{
        display: 'flex',
        justifyContent: 'flex-start',
        maxWidth: COMPOSER_MAX_WIDTH,
        margin: '6px auto 0',
        position: 'relative',
        zIndex: 100,
        pointerEvents: 'none',
      }}
      onMouseEnter={() => {
        clearTimeout(closeTimer.current)
        openTimer.current = arm(() => setExpanded(true), OPEN_DELAY_MS)
      }}
      onMouseLeave={() => {
        clearTimeout(openTimer.current)
        closeTimer.current = arm(() => setExpanded(false), CLOSE_DELAY_MS)
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          height: 26,
          padding: '0 12px',
          borderRadius: 999,
          background: 'var(--pm-elevated)',
          border: '1px solid var(--pm-pop-border)',
          boxShadow: 'var(--pm-shadow-soft)',
          fontSize: 11,
          color: 'var(--pm-text-body)',
          cursor: 'default',
          userSelect: 'none',
          pointerEvents: 'auto',
        }}
      >
        {totalCount > 0 ? (
          <>
            <LoadingOutlined spin style={{ fontSize: 11, color: 'var(--pm-link)', flexShrink: 0 }} />
            <span>{t('background.stripLabel', { count: totalCount })}</span>
          </>
        ) : (
          <>
            <ExclamationCircleOutlined style={{ fontSize: 11, color: 'var(--pm-error)', flexShrink: 0 }} />
            <span>{t('codeIndex.indexFailed')}</span>
          </>
        )}
      </div>
      {expanded && (
        <div
          data-pm-background-tasks-card=""
          style={{
            position: 'absolute',
            bottom: 'calc(100% + 8px)',
            left: 0,
            width: 420,
            maxWidth: 'calc(100vw - 48px)',
            maxHeight: 300,
            overflowY: 'auto',
            pointerEvents: 'auto',
            background: 'var(--pm-elevated)',
            border: '1px solid var(--pm-pop-border)',
            borderRadius: 10,
            boxShadow: 'var(--pm-shadow-pop)',
          }}
        >
          {indexTasks.map((row) => (
            <IndexTaskRowView key={row.root} row={row} />
          ))}
          {agentTasks.map((row) => (
            <AgentTaskRowView
              key={row.id}
              row={row}
              onOpen={onOpenSubAgent}
              onCancel={(id) => {
                if (!conversationId) return
                void window.electronAPI
                  .agentSessionEngineCall(conversationId, 'cancelBackgroundTask', [id])
                  .then(() => refreshAgentTasks.current())
                  .catch(() => { /* best-effort */ })
              }}
            />
          ))}
          {rows.map((row) => (
            <TaskRow key={row.pid} row={row} />
          ))}
        </div>
      )}
    </div>
  )
}

export default BackgroundTasksStrip
