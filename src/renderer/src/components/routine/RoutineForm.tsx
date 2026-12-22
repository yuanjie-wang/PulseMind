// ── Routine form view ──
// The fields column of the routine editor page. Presentation only: draft
// state, validation and the assistant-proposal merge live in
// routine-form-model.ts; the page owns the column header (title / 保存), the
// scroll container, saving and the assistant session.
//
// Field treatment follows the expert editor's form (capability center): the
// fields sit directly on the shared gray surface, labels carry the structure on
// their own, and the explanatory text lives in the placeholders.

import React from 'react'
import { Button, Checkbox, Dropdown, Input, InputNumber, Segmented, Select, Space, Switch, Tag, TimePicker } from 'antd'
import { ClockCircleOutlined, DeleteOutlined, FileTextOutlined, PlusOutlined, RedoOutlined } from '@ant-design/icons'
import dayjs from 'dayjs'
import customParseFormat from 'dayjs/plugin/customParseFormat'
// dayjs(string, format) needs the parser plugin registered before any
// TimeInput converts its "HH:mm" draft value — module scope, once.
dayjs.extend(customParseFormat)
import { checkCron, nextRun } from '../../../../shared/schedule/cron'
import { configToCron } from '../../utils/schedule-builder'
import type { ScheduleConfig } from '../../utils/schedule-builder'
import type { SandboxApprovalMode } from '../../../../shared/sandbox/policy'
import { analyzeCsvBatch, BATCH_TIMEOUT_MINUTE_OPTIONS, DEFAULT_BATCH_CONCURRENCY, MAX_BATCH_ROWS, MAX_BATCH_CONCURRENCY, mergeHeaderParams } from '../../../../shared/routine/batch'
import type { CsvPreview } from '../../../../shared/routine/batch'
import { useTranslation } from '../../i18n/useTranslation'
import { AppliedPatchBar } from '../form-assist/AppliedPatchBar'
import { InsertVariableSelect, insertTokenAtCaret } from './insert-variable'
import { SCHED_DEFAULTS } from './routine-form-model'
import type { RoutineDraftState } from './routine-form-model'
import type { RoutineAssistantPatch } from './routine-assist'
import type { RoutineTrigger, RoutineWebhookTrigger } from '../../../../shared/types/routine'
import { taskWebhookUrl } from '../../../../shared/task/triggers'
import type { TaskKind } from '../../../../shared/task/triggers'
import { normalizeUrlTriggerUrl, URL_INTERVAL_DEFAULT, URL_INTERVAL_OPTIONS } from '../../../../shared/task/url-trigger'
import { ROUTINE_WEBHOOK_UI } from '../../feature-flags'
import { formatDateTime } from '../../utils/datetime'

/** Schedule kinds in Segmented order; short labels — the block control splits
 *  the row evenly, the friendly detail lives in the row below it. Labels are
 *  locale keys resolved at render (Segmented options are built inside the
 *  component where `t` lives). */
const SCHEDULE_KINDS = [
  { value: 'daily', labelKey: 'routineForm.schedDaily' },
  { value: 'weekly', labelKey: 'routineForm.schedWeekly' },
  { value: 'monthly', labelKey: 'routineForm.schedMonthly' },
  { value: 'interval', labelKey: 'routineForm.schedInterval' },
  { value: 'custom', labelKey: 'routineForm.schedCustom' },
]

/** Weekday options in display order (周一 first; cron 0=周日 stays last). */
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

const DEFAULT_TIME = '09:00'
const ROW_LABEL = { fontSize: 12, color: 'var(--pm-text-secondary)' } as const
const CAPTION = { fontSize: 11, color: 'var(--pm-text-muted)', marginTop: 4, textWrap: 'pretty' } as const

/** The enabled schedule body: the wizard step card already carries the single
 *  outer rounded border, so this block only adds a hairline separator instead
 *  of nesting a second bordered rounded box (2026-12-19 visual audit). */
const SCHED_PANEL = {
  marginTop: 10,
  paddingTop: 10,
  borderTop: '1px solid var(--pm-separator-faint)',
} as const

/** One config line inside the panel, above the hint. */
const SCHED_ROW = { display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 } as const

/** Built-in prompt variables (shared/routine/params builtinRoutineVars) — the
 *  runtime half the runner substitutes after the declared params. labelKey
 *  form: the rendered label carries the token (`{{date}}`) verbatim — t() only
 *  interpolates when values are passed. */
const BUILTIN_VAR_OPTIONS = [
  { value: 'date', labelKey: 'routineForm.varDate' },
  { value: 'time', labelKey: 'routineForm.varTime' },
  { value: 'datetime', labelKey: 'routineForm.varDatetime' },
  { value: 'weekday', labelKey: 'routineForm.varWeekday' },
  { value: 'workspace', labelKey: 'routineForm.varWorkspace' },
]

/** Approval ladder — same levels and order as the composer's 授权 button
 *  (chatView.approval.*); undefined = the unattended default. WorkflowRunModal
 *  renders the SAME keys, so both pickers stay one vocabulary. */
export const APPROVAL_OPTIONS = [
  { value: 'always-ask', labelKey: 'routineForm.approvalAlwaysAsk' },
  { value: 'auto', labelKey: 'routineForm.approvalAuto' },
  { value: 'no-sandbox', labelKey: 'routineForm.approvalNoSandbox' },
]

/** Labels carry the structure on their own (the section headings are gone),
 *  so they are set a weight above the inputs — same as the expert form. */
function FieldLabel({ text }: { text: string }): React.ReactElement {
  return <div style={{ marginBottom: 6, fontWeight: 600 }}>{text}</div>
}

/** antd's time picker, not the native <input type=time> (user 2026-09-23:
 *  「不要用蓝色风格」— the native field paints its focused segment with the
 *  browser accent blue, and no CSS reaches it: accent-color computes but the
 *  highlight ignores it). The antd picker takes the app theme (ink primary,
 *  the shared 8px radius), showNow drops the panel's link-blue 此刻 button,
 *  and format pins a 24h HH:mm that no longer follows the OS locale. The
 *  draft keeps its "HH:mm" string — converted at both edges, and a cleared
 *  value falls back to the default exactly as the native field did.
 *
 *  antd v6 made needConfirm=true the default for time pickers (rc-picker's
 *  mergedNeedConfirm = needConfirm ?? multipleInteractivePicker, and a time
 *  picker is a "complexPicker"), so a cell click only moved the panel's
 *  pending value and onChange fired on the footer's ✓ or not at all — the
 *  2026-11-23 report 「改不了定时执行的时间滚轮，一直是9:00」 was pick-then-
 *  click-away doing exactly that (v5 committed on the cell click). Pin the v5
 *  feel explicitly: needConfirm={false} drops the footer button, and
 *  onCalendarChange lands every panel pick in the draft immediately so the
 *  下次运行 hint tracks the wheel without waiting for the popup to close.
 *  Both paths dedupe against the current value — the wf shim pushes an undo
 *  frame per draft change. */
function TimeInput({ value, onChange }: { value: string; onChange: (time: string) => void }): React.ReactElement {
  const picked = dayjs(value, 'HH:mm')
  const commit = (time: dayjs.Dayjs | dayjs.Dayjs[] | null | undefined): void => {
    const next = (Array.isArray(time) ? time[0] : time)?.format('HH:mm') ?? DEFAULT_TIME
    if (next !== value) onChange(next)
  }
  return (
    <TimePicker
      format="HH:mm"
      showNow={false}
      needConfirm={false}
      style={{ width: 110 }}
      value={picked.isValid() ? picked : undefined}
      onCalendarChange={commit}
      onChange={commit}
    />
  )
}

/** 周一…周日 as toggle chips — the multi-select this replaced needed a dropdown
 *  round-trip to see which days are on; these read at a glance. Selected takes
 *  the app's solid-ink look; the stored order stays the display order, so a
 *  saved 周三、周一 reads back as 周一、周三. */
function WeekdayChips({ value, onChange }: { value: number[]; onChange: (weekdays: number[]) => void }): React.ReactElement {
  const { t } = useTranslation()
  const toggle = (day: number): void => {
    const next = value.includes(day) ? value.filter((d) => d !== day) : [...value, day]
    onChange(WEEKDAY_ORDER.filter((d) => next.includes(d)))
  }
  return (
    <div style={{ display: 'flex', gap: 6 }}>
      {WEEKDAY_ORDER.map((day) => {
        const active = value.includes(day)
        return (
          <button
            key={day}
            type="button"
            className={active ? 'pm-sched-chip pm-sched-chip--active' : 'pm-sched-chip'}
            onClick={() => toggle(day)}
            style={{
              flex: 1,
              height: 28,
              padding: 0,
              fontFamily: 'inherit',
              fontSize: 12,
              borderRadius: 6,
              cursor: 'pointer',
              border: `1px solid ${active ? 'var(--pm-ink)' : 'var(--pm-border)'}`,
              background: active ? 'var(--pm-ink)' : 'transparent',
              color: active ? 'var(--pm-ink-contrast)' : 'var(--pm-text-secondary)',
              transition: 'background 0.15s, border-color 0.15s, color 0.15s',
            }}
          >
            {t(`routineForm.weekday${day}`)}
          </button>
        )
      })}
    </div>
  )
}

/** One editor row per friendly schedule kind; each receives its already-narrowed
 *  config so the union never leaks into the input callbacks. */
function DailyScheduleRow({ sched, onChange }: { sched: Extract<ScheduleConfig, { kind: 'daily' }>; onChange: (sched: ScheduleConfig) => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div style={SCHED_ROW}>
      <span style={ROW_LABEL}>{t('routineForm.schedDaily')}</span>
      <TimeInput value={sched.time} onChange={(time) => onChange({ kind: 'daily', time })} />
    </div>
  )
}

function WeeklyScheduleRow({ sched, onChange }: { sched: Extract<ScheduleConfig, { kind: 'weekly' }>; onChange: (sched: ScheduleConfig) => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 10 }}>
      <WeekdayChips value={sched.weekdays} onChange={(weekdays) => onChange({ kind: 'weekly', weekdays, time: sched.time })} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={ROW_LABEL}>{t('routineForm.schedTime')}</span>
        <TimeInput value={sched.time} onChange={(time) => onChange({ kind: 'weekly', weekdays: sched.weekdays, time })} />
      </div>
    </div>
  )
}

function MonthlyScheduleRow({ sched, onChange }: { sched: Extract<ScheduleConfig, { kind: 'monthly' }>; onChange: (sched: ScheduleConfig) => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div style={SCHED_ROW}>
      <span style={ROW_LABEL}>{t('routineForm.schedMonthly')}</span>
      <InputNumber min={1} max={31} style={{ width: 72 }} value={sched.day} onChange={(day) => onChange({ kind: 'monthly', day: day ?? 1, time: sched.time })} />
      <span style={ROW_LABEL}>{t('routineForm.schedDayUnit')}</span>
      <TimeInput value={sched.time} onChange={(time) => onChange({ kind: 'monthly', day: sched.day, time })} />
    </div>
  )
}

function IntervalScheduleRow({ sched, onChange }: { sched: Extract<ScheduleConfig, { kind: 'interval' }>; onChange: (sched: ScheduleConfig) => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div style={SCHED_ROW}>
      <span style={ROW_LABEL}>{t('routineForm.schedInterval')}</span>
      <InputNumber
        min={1}
        max={sched.unit === 'minute' ? 59 : 23}
        style={{ width: 72 }}
        value={sched.every}
        onChange={(every) => onChange({ kind: 'interval', unit: sched.unit, every: every ?? 1 })}
      />
      <Select
        style={{ width: 84 }}
        value={sched.unit}
        onChange={(unit) => {
          // 单位切换必须夹紧 every（full_20261011 M4-P1-2）：30 分钟切到小时
          // 曾原样保留 30——输入框显示超过自己 max 的值，落库 0 */30 * * *，
          // 实际每天 00:00 跑一次而界面说「每隔 30 小时」。一处夹紧两个方向。
          const max = unit === 'minute' ? 59 : 23
          const every = Math.min(Math.max(sched.every, 1), max)
          onChange({ kind: 'interval', unit, every })
        }}
        options={[{ value: 'minute', label: t('routineForm.schedMinutes') }, { value: 'hour', label: t('routineForm.schedHours') }]}
      />
    </div>
  )
}

function CustomScheduleRow({ sched, onChange }: { sched: Extract<ScheduleConfig, { kind: 'custom' }>; onChange: (sched: ScheduleConfig) => void }): React.ReactElement {
  const { t } = useTranslation()
  return (
    <Input
      style={{ marginTop: 10, maxWidth: 320 }}
      value={sched.cron}
      onChange={(e) => onChange({ kind: 'custom', cron: e.target.value })}
      placeholder={t('routineForm.cronPlaceholder')}
    />
  )
}

/** The 定时执行 block: switch, kind Segmented, per-kind rows, next-run hint and
 *  the missed-fire policy. The enabled body sits in SCHED_PANEL so the whole
 *  block reads as one control; split from RoutineForm to keep each component
 *  small. */
export function ScheduleSection({ draft, onChange }: { draft: RoutineDraftState; onChange: (draft: RoutineDraftState) => void }): React.ReactElement {
  const { t } = useTranslation()
  const cronCheck = draft.sched.kind === 'custom' ? checkCron(draft.sched.cron) : null
  const cronInvalid = !!cronCheck && !cronCheck.valid
  const hint = (): React.ReactNode => {
    if (!draft.scheduleEnabled) return t('routineForm.schedOffHint')
    if (draft.sched.kind === 'custom') {
      return cronCheck?.valid
        ? t('routineForm.nextRun', { time: formatDateTime(nextRun(draft.sched.cron)!) })
        : t('routineForm.cronInvalid', { error: cronCheck?.error ?? '' })
    }
    const next = nextRun(configToCron(draft.sched))
    return next ? t('routineForm.nextRun', { time: formatDateTime(next) }) : null
  }
  const pickKind = (kind: ScheduleConfig['kind']): void => {
    onChange({
      ...draft,
      sched: kind === 'custom'
        ? { kind: 'custom', cron: draft.sched.kind === 'custom' ? draft.sched.cron : '0 9 * * *' }
        : { ...SCHED_DEFAULTS[kind], ...(('time' in draft.sched) ? { time: draft.sched.time } : {}) },
    })
  }
  return (
    <div data-routine-field="schedule">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <span style={{ fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <ClockCircleOutlined style={{ color: draft.scheduleEnabled ? 'var(--pm-ink)' : 'var(--pm-text-muted)' }} />
          {t('routineForm.schedTitle')}
        </span>
        <Switch size="small" checked={draft.scheduleEnabled} onChange={(scheduleEnabled) => onChange({ ...draft, scheduleEnabled })} />
      </div>
      {draft.scheduleEnabled ? (
        <div className="pm-sched-panel" style={SCHED_PANEL}>
          <Segmented
            block
            value={draft.sched.kind}
            onChange={(kind) => pickKind(kind as ScheduleConfig['kind'])}
            options={SCHEDULE_KINDS.map((k) => ({ value: k.value, label: t(k.labelKey) }))}
          />
          {draft.sched.kind === 'daily' && <DailyScheduleRow sched={draft.sched} onChange={(sched) => onChange({ ...draft, sched })} />}
          {draft.sched.kind === 'weekly' && <WeeklyScheduleRow sched={draft.sched} onChange={(sched) => onChange({ ...draft, sched })} />}
          {draft.sched.kind === 'monthly' && <MonthlyScheduleRow sched={draft.sched} onChange={(sched) => onChange({ ...draft, sched })} />}
          {draft.sched.kind === 'interval' && <IntervalScheduleRow sched={draft.sched} onChange={(sched) => onChange({ ...draft, sched })} />}
          {draft.sched.kind === 'custom' && <CustomScheduleRow sched={draft.sched} onChange={(sched) => onChange({ ...draft, sched })} />}
          <div
            className="pm-sched-hint"
            style={{
              ...CAPTION,
              marginTop: 10,
              display: 'flex',
              alignItems: 'center',
              gap: 4,
              color: cronInvalid ? 'var(--pm-error)' : 'var(--pm-text-muted)',
            }}
          >
            {!cronInvalid && <ClockCircleOutlined />}
            {hint()}
          </div>
          <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--pm-border-hairline)' }}>
            <FieldLabel text={t('routineForm.catchUpLabel')} />
            <Select
              style={{ width: 240 }}
              value={draft.catchUp}
              onChange={(catchUp) => onChange({ ...draft, catchUp })}
              options={[
                { value: 'once' as const, label: t('routineForm.catchUpOnce') },
                { value: 'skip' as const, label: t('routineForm.catchUpSkip') },
              ]}
            />
          </div>
        </div>
      ) : (
        <div style={CAPTION}>{hint()}</div>
      )}
    </div>
  )
}

/** Undo bar for the assistant's auto-applied patch (user ruling 2026-09-20:
 *  no review card — the patch lands in the form directly and this bar is the
 *  way back). Sits at the top of the form column, where the review card used
 *  to be. */
function RoutineAppliedBar({ applied, onUndo }: { applied: RoutineAssistantPatch; onUndo: () => void }): React.ReactElement {
  const { t } = useTranslation()
  const summary = `${t('formAssist.autoFilled')}${applied.name ? `：「${applied.name}」` : ''}`
  return <AppliedPatchBar summary={summary} onUndo={onUndo} />
}

/** The 批量数据 block (PLAN-routine-batch M5): an optional CSV/Excel file whose
 *  headers map to the params above. The file itself is read main-side (preview
 *  IPC — .csv/.txt through the GBK-fallback parser, .xlsx through its first
 *  worksheet) — the section only shows its verdict: mapping badges on the
 *  header row, the first rows, and why a run would refuse (missing required
 *  column / over the row cap). The read carries no params: the mapping is
 *  recomputed on every render from the cached headers (analyzeCsvBatch), so a
 *  param keystroke never re-reads the file.
 *
 *  Header→param auto-import (user 2026-10-11): a successful preview that was
 *  ARMED by an explicit pick merges every not-yet-declared header into the
 *  params (mergeHeaderParams) — no manual param editing. The arm flag is what
 *  keeps re-opening a saved routine from resurrecting params the user deleted:
 *  the mount preview runs unarmed. Re-picking the SAME file bumps `readTick`
 *  (the path effect alone wouldn't re-fire), so the re-read re-syncs — that is
 *  the recovery path for an over-deleted param list. */
export function BatchSection({ draft, onChange, concurrency }: {
  draft: RoutineDraftState
  onChange: (draft: RoutineDraftState) => void
  /** 并发行的锁（P3 两模式对齐，2026-11-08）：工作流的实例是串行 FIFO，
   *  并发恒 1。行照常渲染但禁用——退场会让「工作流没有并发设定」这个事实
   *  不可见，禁用 + 原因才是如实展示（同 no-API-key 浏览器 URL 面板的裁定）。 */
  concurrency?: { locked: boolean; reason?: string }
}): React.ReactElement {
  const { t } = useTranslation()
  /** The read result tagged with the path it came from — a mismatch (file
   *  switched, read still in flight) renders as "nothing yet" instead of the
   *  previous file's verdict, which is what lets the effect stay async-only. */
  const [entry, setEntry] = React.useState<{ path: string; preview: CsvPreview | null; error: string | null } | null>(null)
  const csvPath = draft.batch?.csvPath ?? ''
  /** Latest-ref pair for the async sync: the preview's .then must merge into
   *  the draft the user is editing NOW (they may have typed params while the
   *  read was in flight), not the one captured when the effect ran — and the
   *  refs keep the preview effect's deps down to [csvPath, readTick] (a fresh
   *  onChange identity per render would otherwise re-preview on every
   *  keystroke). Synced from a deps-less effect, never during render — the
   *  IPC round trip is always at least a task long, so the refs are current
   *  by the time the preview settles. */
  const draftRef = React.useRef(draft)
  const onChangeRef = React.useRef(onChange)
  React.useEffect(() => {
    draftRef.current = draft
    onChangeRef.current = onChange
  })
  /** Set by an explicit pick, consumed by the next settled preview. */
  const pendingSyncRef = React.useRef(false)
  /** Re-read nonce for a same-path re-pick. */
  const [readTick, setReadTick] = React.useState(0)

  React.useEffect(() => {
    if (!csvPath) return
    let cancelled = false
    void window.electronAPI.routineCsvPreview(csvPath, undefined)
      .then((res) => {
        if (cancelled) return
        setEntry({
          path: csvPath,
          preview: res.ok && res.preview ? res.preview : null,
          error: res.ok ? null : (res.error ?? t('batchRun.readFailed')),
        })
        if (pendingSyncRef.current) {
          pendingSyncRef.current = false
          if (res.ok && res.preview) {
            const base = draftRef.current
            const merged = mergeHeaderParams(base.params, res.preview.headers)
            if (merged.length > (base.params?.length ?? 0)) {
              onChangeRef.current({ ...base, params: merged })
            }
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          pendingSyncRef.current = false
          setEntry({ path: csvPath, preview: null, error: t('batchRun.readFailed') })
        }
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the dep pair is pinned by tests/routine-batch-wiring（nonce 是真实依赖）；t 是稳定 useCallback
  }, [csvPath, readTick])

  const current = entry?.path === csvPath ? entry : null
  const preview = current?.preview ?? null
  const error = current?.error ?? null
  // Live mapping over the cached headers; empty rows are fine — only the
  // header verdict is recomputed, the row count already lives on the preview.
  const liveAnalysis = preview ? analyzeCsvBatch(preview.headers, [], draft.params) : null

  const pick = async (): Promise<void> => {
    try {
      const res = await window.electronAPI.showOpenDialog({
        properties: ['openFile'],
        filters: [{ name: t('routineCenter.batchData'), extensions: ['csv', 'txt', 'xlsx'] }],
      })
      const p = res.filePaths[0]
      if (!res.canceled && p) {
        pendingSyncRef.current = true
        // Same file re-picked: the path effect won't re-fire on an unchanged
        // path, so bump the read tick — the re-read re-syncs the headers
        // (restores params the user has since deleted).
        if (p === csvPath) setReadTick((t) => t + 1)
        else onChange({ ...draft, batch: { ...(draft.batch ?? {}), csvPath: p } })
      }
    } catch { /* dialog is best-effort; the section stays as it was */ }
  }

  const shownHeaders = preview?.headers.slice(0, 8) ?? []
  return (
    <div data-routine-field="batch">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <FieldLabel text={t('routineForm.batchTitle')} />
        {draft.batch && (
          <Button size="small" type="text" icon={<DeleteOutlined />} onClick={() => onChange({ ...draft, batch: undefined })}>
            {t('routineForm.batchClear')}
          </Button>
        )}
      </div>
      {!draft.batch ? (
        <>
          <Button type="dashed" block icon={<FileTextOutlined />} onClick={() => void pick()}>{t('routineForm.batchPick')}</Button>
          <div style={CAPTION}>{t('routineForm.batchPickCaption')}</div>
        </>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }} data-routine-field="batch-file">
            <Tag style={{ marginInlineEnd: 0, maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} icon={<FileTextOutlined />}>
              {draft.batch.csvPath}
            </Tag>
            <Button size="small" onClick={() => void pick()}>{t('routineForm.batchChange')}</Button>
          </div>
          {error && <div style={{ ...CAPTION, color: 'var(--pm-error)', marginTop: 8 }}>{error}</div>}
          {preview && (
            <>
              <div style={{ borderTop: '1px solid var(--pm-separator-faint)', borderBottom: '1px solid var(--pm-separator-faint)', overflow: 'hidden', marginTop: 10 }} data-routine-batch-preview>
                <div style={{ display: 'flex', background: 'var(--pm-fill)' }}>
                  {shownHeaders.map((h) => {
                    const param = draft.params.find((p) => p.key === h)
                    return (
                      <div key={h} style={{ flex: 1, minWidth: 0, padding: '6px 8px', fontSize: 11, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {param ? <span style={{ color: 'var(--pm-success)' }}>{h} · {param.label || param.key}</span> : <span style={{ color: 'var(--pm-text-muted)' }}>{h} · {t('routineForm.batchUnused')}</span>}
                      </div>
                    )
                  })}
                  {(preview.headers.length ?? 0) > shownHeaders.length && (
                    <div style={{ padding: '6px 8px', fontSize: 11, color: 'var(--pm-text-muted)', flexShrink: 0 }}>{t('routineForm.batchMoreColumns', { count: preview.headers.length - shownHeaders.length })}</div>
                  )}
                </div>
                {preview.previewRows.map((row, i) => (
                  <div key={i} style={{ display: 'flex', borderTop: '1px solid var(--pm-border-faint)' }}>
                    {shownHeaders.map((_h, j) => (
                      <div key={j} style={{ flex: 1, minWidth: 0, padding: '5px 8px', fontSize: 12, color: 'var(--pm-text-quiet)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {row[j] ?? ''}
                      </div>
                    ))}
                  </div>
                ))}
              </div>
              <div style={CAPTION}>{t('routineForm.batchPreviewSummary', { total: preview.totalRows, rows: preview.previewRows.length })}</div>
              {liveAnalysis && liveAnalysis.missingRequiredHeaders.length > 0 && (
                <div style={{ ...CAPTION, color: 'var(--pm-error)' }}>{t('routineForm.batchMissingRequired', { headers: liveAnalysis.missingRequiredHeaders.join(t('batchRun.listSeparator')) })}</div>
              )}
              {liveAnalysis && liveAnalysis.unmatchedHeaders.length > 0 && (
                <div style={CAPTION}>{t('routineForm.batchUnmatched', { headers: liveAnalysis.unmatchedHeaders.join(t('batchRun.listSeparator')) })}</div>
              )}
              {preview.overRowLimit && (
                <div style={{ ...CAPTION, color: 'var(--pm-error)' }}>{t('routineForm.batchOverLimit', { total: preview.totalRows, limit: MAX_BATCH_ROWS })}</div>
              )}
            </>
          )}
          <div style={{ marginTop: 12 }}>
            <FieldLabel text={t('routineForm.batchConcurrency')} />
            <Select
              style={{ width: 200 }}
              disabled={concurrency?.locked}
              value={concurrency?.locked ? 1 : (draft.batch.concurrency ?? DEFAULT_BATCH_CONCURRENCY)}
              onChange={(concurrency) => onChange({ ...draft, batch: { ...draft.batch!, concurrency } })}
              options={Array.from({ length: MAX_BATCH_CONCURRENCY }, (_, i) => ({ value: i + 1, label: t('batchRun.concurrencyOption', { count: i + 1 }) }))}
            />
            <div style={CAPTION}>
              {concurrency?.locked
                ? (concurrency.reason ?? t('routineForm.batchConcurrencyLocked'))
                : t('routineForm.batchConcurrencyCaption')}
            </div>
          </div>
          <div style={{ marginTop: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <Switch
                size="small"
                checked={!!draft.batch.applyToSchedule}
                onChange={(applyToSchedule) => onChange({ ...draft, batch: { ...draft.batch!, applyToSchedule } })}
              />
              <span style={ROW_LABEL}>{t('routineForm.batchApplySchedule')}</span>
            </div>
            <div style={CAPTION}>{t('routineForm.batchApplyScheduleCaption')}</div>
          </div>
        </>
      )}
    </div>
  )
}

export interface TaskRunContextValue {
  workspaceDir?: string
  approvalMode?: SandboxApprovalMode
  profileId?: string
}

/** The 运行环境 fields, kind-agnostic (P3 任务中心)：routine 的 draft 与
 *  workflow 的 def 各自包一层绑定。Every field is optional — absent = the
 *  conversation-default behavior (a minted session folder / the unattended
 *  approval level / the active profile at run time), stated in the captions
 *  so an untouched form is never a mystery. */
export function TaskRunContextFields({ value, onChange, models, activeModelId }: {
  value: TaskRunContextValue
  onChange: (patch: Partial<TaskRunContextValue>) => void
  models: Array<{ id: string; name: string; providerName?: string }>
  activeModelId?: string
}): React.ReactElement {
  const { t } = useTranslation()
  const pickWorkspaceDir = async (): Promise<void> => {
    try {
      const res = await window.electronAPI.showOpenDialog({ properties: ['openDirectory'] })
      if (!res.canceled && res.filePaths[0]) onChange({ workspaceDir: res.filePaths[0] })
    } catch { /* dialog is best-effort; the input stays hand-editable */ }
  }
  // A stored routine can point at a since-deleted profile — keep the raw value
  // visible (and clearable) instead of antd printing the bare id.
  const modelValue = value.profileId
  const toOption = (p: { id: string; name: string }) => ({
    value: p.id,
    label: p.id === activeModelId ? t('routineForm.modelCurrentSuffix', { name: p.name }) : p.name,
  })
  // Grouped by 供应商 when more than one is in play; a single provider stays
  // flat (a lone group header is noise).
  const providerNames: string[] = []
  for (const p of models) {
    const name = p.providerName ?? ''
    if (!providerNames.includes(name)) providerNames.push(name)
  }
  const modelOptions: Array<{ value: string; label: string } | { label: string; options: Array<{ value: string; label: string }> }> =
    providerNames.length <= 1
      ? models.map(toOption)
      : providerNames.map((name) => ({
          label: name,
          options: models.filter((p) => (p.providerName ?? '') === name).map(toOption),
        }))
  if (modelValue && !models.some((p) => p.id === modelValue)) {
    modelOptions.unshift({ value: modelValue, label: t('routineForm.modelDeletedOption', { id: modelValue }) })
  }
  const activeModel = models.find((p) => p.id === activeModelId)
  return (
    <div>
      <div>
        <FieldLabel text={t('routineForm.workspaceLabel')} />
        <div style={{ display: 'flex', gap: 8, maxWidth: 560 }} data-routine-field="workspace">
          <Input
            style={{ flex: 1, minWidth: 0 }}
            value={value.workspaceDir ?? ''}
            placeholder={t('routineForm.workspacePlaceholder')}
            onChange={(e) => onChange({ workspaceDir: e.target.value })}
            allowClear
          />
          <Button onClick={() => void pickWorkspaceDir()}>{t('routineForm.choose')}</Button>
        </div>
        <div style={CAPTION}>{t('routineForm.workspaceCaption')}</div>
      </div>
      <div style={{ marginTop: 14 }} data-routine-field="approval">
        <FieldLabel text={t('routineForm.approvalLabel')} />
        <Select
          style={{ width: 220 }}
          value={value.approvalMode}
          placeholder={t('routineForm.approvalPlaceholder')}
          allowClear
          onChange={(approvalMode) => onChange({ approvalMode: approvalMode as SandboxApprovalMode | undefined })}
          options={APPROVAL_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))}
        />
        <div style={CAPTION}>{t('routineForm.approvalCaption')}</div>
      </div>
      <div style={{ marginTop: 14 }} data-routine-field="model">
        <FieldLabel text={t('routineForm.modelLabel')} />
        <Select
          style={{ width: '100%', maxWidth: 480 }}
          value={modelValue}
          placeholder={activeModel?.name
            ? t('routineForm.modelPlaceholderNamed', { name: activeModel.name })
            : t('routineForm.modelPlaceholder')}
          allowClear
          onChange={(profileId) => onChange({ profileId: profileId ?? undefined })}
          options={modelOptions}
        />
        <div style={CAPTION}>{t('routineForm.modelCaption')}</div>
      </div>
    </div>
  )
}

/** The 运行环境 block (routine 绑定壳，P3 起内部渲染 kind-agnostic 的
 *  TaskRunContextFields)。 */
export function RunContextSection({ draft, onChange, models, activeModelId }: {
  draft: RoutineDraftState
  onChange: (draft: RoutineDraftState) => void
  models: Array<{ id: string; name: string; providerName?: string }>
  activeModelId?: string
}): React.ReactElement {
  return (
    <TaskRunContextFields
      value={draft}
      onChange={(patch) => onChange({ ...draft, ...patch })}
      models={models}
      activeModelId={activeModelId}
    />
  )
}

/** The 最长执行时长 block (2026-11-17：从批量数据块提升为任务级配置，挂在
 *  向导「运行设置」步——不再要求选了批量文件才可见)。Kind-agnostic minutes
 *  select：routine 臂绑任务级 `timeoutMinutes`（约束单笔运行与批量的每一行），
 *  workflow 臂绑 `params.stageTimeoutMinutes`（单环节硬超时）——label/caption/
 *  缺省值随绑定走，两种语义各自如实陈述。值恒存显式数字（存 15 = 默认值的
 *  显式形态，行为一致）。 */
export function TimeoutMinutesSection({ value, onChange, fallback, label, caption, neverLabel }: {
  /** Already-resolved minutes (caller applies its own default — routine 15,
   *  workflow 30, the two semantics do not share a fallback). */
  value: number
  onChange: (minutes: number) => void
  label: string
  caption: string
  fallback: number
  /** Present = prepend a 「0 = 永不超时」 option. 两臂都传（user 2026-11-23：
   *  会话类日常任务同样要有永不超时；此前的「routine 必须保有硬上限」裁定
   *  随之作废）——0 在两条执行链里都是「不武装计时器」。 */
  neverLabel?: string
}): React.ReactElement {
  const { t } = useTranslation()
  const options = [
    ...(neverLabel != null ? [{ value: 0, label: neverLabel }] : []),
    ...BATCH_TIMEOUT_MINUTE_OPTIONS.map((m) => ({ value: m, label: t('routineWorkspace.timeoutMinutes', { minutes: m }) })),
  ]
  return (
    <div style={{ marginTop: 14 }} data-routine-field="timeout">
      <FieldLabel text={label} />
      <Select
        style={{ width: 220 }}
        value={value ?? fallback}
        onChange={onChange}
        options={options}
        data-run-timeout
      />
      <div style={CAPTION}>{caption}</div>
    </div>
  )
}

/** The 事件触发 block (PLAN-routine-triggers M1): local event sources that run
 *  the task outside the cron schedule — a watched file/folder, or a loopback
 *  webhook POST. The form manages AT MOST ONE of each; the stored type allows
 *  more but the UI has no reason to. The webhook token is displayed from the
 *  stored value; 重铸 just blanks it — the STORE mints the replacement at
 *  save, the UI never invents secrets. The webhook arm is gated off behind
 *  ROUTINE_WEBHOOK_UI (feature-flags) — stored webhook triggers keep firing,
 *  the switch and the fire URL just stop rendering. */
export function TriggersSection({ draft, onChange, webhook }: {
  draft: RoutineDraftState
  onChange: (draft: RoutineDraftState) => void
  /** 触发地址的归属（2026-11-08 两模式同一套）：缺省 = 对话式任务，id 取
   *  draft.id；工作流传 `{ kind: 'workflow', id: def.id }`。路由与主进程监听
   *  同源（shared/task/triggers 的 TASK_TRIGGER_PATH），不在这里手拼前缀。 */
  webhook?: { kind: TaskKind; id?: string }
}): React.ReactElement {
  const { t } = useTranslation()
  const fileTrigger = draft.triggers?.find((t): t is Extract<RoutineTrigger, { type: 'file' }> => t.type === 'file')
  const webhookTrigger = draft.triggers?.find((t): t is RoutineWebhookTrigger => t.type === 'webhook')
  const urlTrigger = draft.triggers?.find((t): t is Extract<RoutineTrigger, { type: 'url' }> => t.type === 'url')
  const setTriggers = (next: RoutineTrigger[]): void => onChange({ ...draft, triggers: next.length > 0 ? next : undefined })

  // The loopback port resolves once per mount; 0 = the endpoint is dormant —
  // the URL line then says so instead of showing a dead address. The fetch is
  // skipped while the webhook surface is gated off (feature-flags) — the port
  // feeds only the fire URL below.
  const [port, setPort] = React.useState(0)
  React.useEffect(() => {
    if (!ROUTINE_WEBHOOK_UI) return
    let cancelled = false
    void window.electronAPI.routineTriggersInfo()
      .then((info) => { if (!cancelled) setPort(info.port) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  const triggerKind: TaskKind = webhook?.kind ?? 'routine'
  const triggerId = webhook?.id ?? draft.id
  const fireUrl = webhookTrigger?.token ? taskWebhookUrl(triggerKind, triggerId ?? '', port, webhookTrigger.token) : null

  const browsePath = async (kind: 'file' | 'folder'): Promise<void> => {
    try {
      // Windows / Linux cannot show a file selector and a directory selector in
      // one dialog — with both requested only the directory selector appears,
      // so the kind is decided BEFORE the dialog opens (same split as the
      // composer's attach menu, 2026-11-24).
      const res = await window.electronAPI.showOpenDialog({
        properties: kind === 'folder' ? ['openDirectory'] : ['openFile'],
      })
      const p = res.filePaths[0]
      if (!res.canceled && p && fileTrigger && !fileTrigger.paths.includes(p)) {
        setTriggers((draft.triggers ?? []).map((t) => (t.type === 'file' ? { ...t, paths: [...t.paths, p] } : t)))
      }
    } catch { /* dialog is best-effort; the section stays as it was */ }
  }

  const patchFile = (patch: (t: Extract<RoutineTrigger, { type: 'file' }>) => RoutineTrigger): void => {
    setTriggers((draft.triggers ?? []).map((t) => (t.type === 'file' ? patch(t) : t)))
  }
  const patchUrl = (patch: (t: Extract<RoutineTrigger, { type: 'url' }>) => RoutineTrigger): void => {
    setTriggers((draft.triggers ?? []).map((t) => (t.type === 'url' ? patch(t) : t)))
  }
  // The URL line is judged by the same rule the store normalizes with — an
  // address the store would silently drop is flagged here, before the save.
  const urlInvalid = !!urlTrigger && urlTrigger.url.trim() !== '' && normalizeUrlTriggerUrl(urlTrigger.url) === undefined
  const intervalLabel = (minutes: number): string => {
    if (minutes % 1440 === 0) return t('routineForm.triggerUrlDaily')
    if (minutes >= 60 && minutes % 60 === 0) return t('routineForm.triggerUrlHours', { hours: minutes / 60 })
    return t('routineForm.triggerUrlMinutes', { minutes })
  }

  return (
    <div data-routine-field="triggers">
      <FieldLabel text={t('routineForm.triggersLabel')} />
      <div style={CAPTION}>{t('routineForm.triggersCaption')}</div>
      <div style={SCHED_ROW}>
        <Switch
          size="small"
          checked={!!fileTrigger}
          onChange={(on) => {
            setTriggers(on
              ? [...(draft.triggers ?? []).filter((t) => t.type !== 'file'), { type: 'file', paths: fileTrigger && fileTrigger.paths.length > 0 ? fileTrigger.paths : [''] }]
              : (draft.triggers ?? []).filter((t) => t.type !== 'file'))
          }}
        />
        <span style={ROW_LABEL}>{t('routineForm.triggerFile')}</span>
      </div>
      {fileTrigger && (
        <div style={{ marginTop: 8 }}>
          {fileTrigger.paths.map((p, i) => (
            <Space key={i} style={{ display: 'flex', marginBottom: 6 }}>
              <Input
                style={{ width: 330 }}
                value={p}
                placeholder={t('routineForm.triggerFilePlaceholder')}
                onChange={(e) => {
                  const paths = [...fileTrigger.paths]
                  paths[i] = e.target.value
                  patchFile((t) => ({ ...t, paths }))
                }}
              />
              <Dropdown
                trigger={['click']}
                menu={{
                  items: [
                    { key: 'file', label: t('routineForm.triggerPickFile') },
                    { key: 'folder', label: t('routineForm.triggerPickFolder') },
                  ],
                  onClick: ({ key }) => void browsePath(key === 'folder' ? 'folder' : 'file'),
                }}
              >
                <Button size="small">{t('routineForm.browse')}</Button>
              </Dropdown>
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                onClick={() => {
                  const paths = fileTrigger.paths.filter((_, j) => j !== i)
                  if (paths.length > 0) patchFile((t) => ({ ...t, paths }))
                  else setTriggers((draft.triggers ?? []).filter((t) => t.type !== 'file'))
                }}
              />
            </Space>
          ))}
          <Space style={{ marginBottom: 6 }}>
            <Button
              size="small"
              type="dashed"
              icon={<PlusOutlined />}
              onClick={() => patchFile((t) => ({ ...t, paths: [...t.paths, ''] }))}
            >
              {t('routineForm.addPath')}
            </Button>
            <span style={ROW_LABEL}>{t('routineForm.debouncePrefix')}</span>
            <InputNumber
              size="small"
              min={1}
              max={60}
              value={Math.round((fileTrigger.debounceMs ?? 5000) / 1000)}
              onChange={(v) => patchFile((t) => ({ ...t, debounceMs: Number.isFinite(v) ? Number(v) * 1000 : undefined }))}
            />
            <span style={ROW_LABEL}>{t('routineForm.debounceSuffix')}</span>
          </Space>
        </div>
      )}
      <div style={SCHED_ROW}>
        <Switch
          size="small"
          checked={!!urlTrigger}
          onChange={(on) => {
            setTriggers(on
              ? [...(draft.triggers ?? []).filter((t) => t.type !== 'url'), { type: 'url', url: urlTrigger?.url ?? '', intervalMinutes: urlTrigger?.intervalMinutes ?? URL_INTERVAL_DEFAULT }]
              : (draft.triggers ?? []).filter((t) => t.type !== 'url'))
          }}
        />
        <span style={ROW_LABEL}>{t('routineForm.triggerUrl')}</span>
      </div>
      {urlTrigger && (
        <div style={{ marginTop: 8 }}>
          <div style={CAPTION}>{t('routineForm.triggerUrlCaption')}</div>
          <Space style={{ display: 'flex', marginBottom: 6, flexWrap: 'wrap' }} align="start">
            <Input
              style={{ width: 330 }}
              value={urlTrigger.url}
              status={urlInvalid ? 'error' : undefined}
              placeholder={t('routineForm.triggerUrlPlaceholder')}
              onChange={(e) => patchUrl((t) => ({ ...t, url: e.target.value }))}
            />
            <Select
              size="small"
              style={{ width: 120, flexShrink: 0 }}
              value={urlTrigger.intervalMinutes ?? URL_INTERVAL_DEFAULT}
              options={URL_INTERVAL_OPTIONS.map((m) => ({ value: m, label: intervalLabel(m) }))}
              onChange={(v) => patchUrl((t) => ({ ...t, intervalMinutes: v }))}
            />
          </Space>
          {urlInvalid && <div style={{ ...CAPTION, color: 'var(--pm-error)' }}>{t('routineForm.triggerUrlInvalid')}</div>}
        </div>
      )}
      {ROUTINE_WEBHOOK_UI && (
        <>
          <div style={SCHED_ROW}>
            <Switch
              size="small"
              checked={!!webhookTrigger}
              onChange={(on) => {
                setTriggers(on
                  ? [...(draft.triggers ?? []).filter((t) => t.type !== 'webhook'), { type: 'webhook', token: webhookTrigger?.token ?? '' }]
                  : (draft.triggers ?? []).filter((t) => t.type !== 'webhook'))
              }}
            />
            <span style={ROW_LABEL}>{t('routineForm.triggerWebhook')}</span>
          </div>
          {webhookTrigger && (
            <div style={{ marginTop: 8 }}>
              <div style={CAPTION}>{t('routineForm.webhookCaption')}</div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, flexWrap: 'wrap' }}>
                {fireUrl ? (
                  <>
                    <Input size="small" readOnly value={fireUrl} style={{ maxWidth: 430, fontSize: 11 }} />
                    <Button size="small" onClick={() => { void navigator.clipboard.writeText(fireUrl).catch(() => {}) }}>{t('common.copy')}</Button>
                  </>
                ) : (
                  <span style={CAPTION}>
                    {triggerId ? (port > 0 ? t('routineForm.webhookTokenPending') : t('routineForm.webhookPortDown')) : t('routineForm.webhookSaveFirst')}
                  </span>
                )}
                <Button
                  size="small"
                  icon={<RedoOutlined />}
                  onClick={() => setTriggers((draft.triggers ?? []).map((t) => (t.type === 'webhook' ? { ...t, token: '' } : t)))}
                >
                  {t('routineForm.recastToken')}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

export interface RoutineFormProps {
  draft: RoutineDraftState
  onChange: (draft: RoutineDraftState) => void
  /** Non-null = the assistant's latest patch is in this form; the undo bar
   *  offers the way back (a newer patch replaces it, a prose reply or the
   *  undo itself retires it). */
  appliedAssistantPatch: RoutineAssistantPatch | null
  onUndoAssistantPatch: () => void
  /** Model profiles for the 模型 select, narrowed to what a picker needs
   *  (id + display name + the provider's display name for grouping) — the
   *  credentials never belong in a form component. */
  models: Array<{ id: string; name: string; providerName?: string }>
  activeModelId?: string
}

export interface PromptContentSectionProps {
  draft: RoutineDraftState
  onChange: (draft: RoutineDraftState) => void
}

/** 任务内容步（routine 侧，P3 任务中心）：提示词 + 插入变量。
 *  data-routine-field 标记原样保留（探针/wiring 依赖）。 */
export function PromptContentSection({ draft, onChange }: PromptContentSectionProps): React.ReactElement {
  // caret 插入的机制（原生 textarea 的 selection 读写 + setSelectionRange 先于
  // focus）在 insert-variable.tsx——工作流属性面板用的是同一份。
  const { t } = useTranslation()
  const promptAreaRef = React.useRef<React.ComponentRef<typeof Input.TextArea> | null>(null)
  const declaredVars = draft.params
    .filter((p) => p.key.trim())
    .map((p) => ({ value: p.key, label: `${p.label || p.key} {{${p.key}}}` }))
  const insertVar = (key: string): void => insertTokenAtCaret(promptAreaRef, draft.prompt, key, (next) => onChange({ ...draft, prompt: next }))
  return (
    <>
      <div data-routine-field="prompt" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 }} data-routine-field="prompt-head">
          <FieldLabel text={t('routineForm.promptLabel')} />
          <InsertVariableSelect
            placeholder={t('routineForm.insertVariable')}
            onInsert={insertVar}
            groups={[
              { label: t('routineForm.builtinVarsGroup'), options: BUILTIN_VAR_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })) },
              ...(declaredVars.length > 0 ? [{ label: t('routineForm.taskVarsGroup'), options: declaredVars }] : []),
            ]}
          />
        </div>
        {/* 2026-11-23（user：提示词框「滚动条滚动不顺滑」「可以向下撑满」，二次裁定
            「要撑到底」）：盒子的高度不再由行数决定，而是占满编辑器卡片剩下的
            高度——外层链路 TaskWizardPage 内容步 height:'100%' → 本层 flex:1 →
            这里 flex:1，textarea 用 styles.textarea 吃到 flex（antd 的 TextArea
            style 只透传 resize，其余样式必须走 styles.textarea 才落到元素上）。
            autoSize 已退场：它的内联行高会与 flex 拉伸互相打架，而且「随内容
            长高」的终点仍是内容高度、撑不到底。内容超过盒子时由 textarea 自己
            滚动（页面滚动容器因此只剩一个滚动目标）——「滚动不顺滑」的两段式
            手感消失。resize:'none' 拧掉 antd 缺省的垂直手柄（textarea.ant-input
            带 resize:vertical，能一路拖满整页）。minHeight 保住短窗口下的可用
            高度，再矮就交给页面滚动。 */}
        {/* 2026-11-23 同一报告的「滚动条滚动不顺滑」最终结论（用户补充后重新实测）：
            不是手感、不是抓握区——是「滚动条不跟随滚动，等内容停止滚动时，滚动条
            才更新位置」。真 App 里用合成器手势滚动（CDP Input.synthesizeScrollGesture，
            等价于触控板）逐帧解像素：拇指全程钉在 y 197–373 不动（34 帧里只有 4 个
            位置签名），手势一结束才一跳落到 302–478；同一个框换成原生滚动条，34 帧
            里 25–33 个位置、逐帧跟随后再淡出。原因是自定义 ::-webkit-scrollbar 由
            主线程绘制，而 Chromium 的线程化滚动在合成器线程推进偏移、手势期间不重绘
            该层——于是拇指停更。裸 div 挂上全局 6px 自定义条同样冻结，所以这不是这
            个输入框的问题。修法 = index.html 全局改用标准属性（scrollbar-width:
            thin + scrollbar-color，由合成器绘制），自定义条规则整份撤掉——这个框
            不再需要自己的 className。这里只留 overscroll-behavior: contain（到头的
            滚轮不再递给向导页面；CSS 静态表里写不了这个属性，只能走 styles）。
            红线：别在任何地方重新声明 ::-webkit-scrollbar，拇指会重新冻结。 */}
        <Input.TextArea
          ref={promptAreaRef}
          value={draft.prompt}
          onChange={(e) => onChange({ ...draft, prompt: e.target.value })}
          style={{ resize: 'none' }}
          styles={{ textarea: { flex: 1, minHeight: 160, overscrollBehavior: 'contain' } }}
          placeholder={t('routineForm.promptPlaceholder')}
        />
      </div>
    </>
  )
}

/** 变量声明的一行：routine 的 RoutineParam 与 workflow 的 WorkflowInputDef
 *  结构同形（后者多一个 multiline），所以两种模式共用同一个编辑器。 */
export interface VariableRow {
  key: string
  label: string
  required?: boolean
  default?: string
  /** 只有 workflow 有这一维（启动表单渲染成多行文本域）。 */
  multiline?: boolean
}

export interface VariableSectionProps {
  rows: VariableRow[]
  onChange: (rows: VariableRow[]) => void
  /** 多行开关只在实体真的有这个字段时出现——routine 的变量声明没有，
   *  画出来就是个存不住的控件。 */
  showMultiline?: boolean
}

/** 变量声明编辑（user 2026-11-08）：两种任务模式共用同一份行布局与
 *  文案——对话式任务侧的行是标准（变量名 / 显示名 / 默认值 / 必填 /
 *  删除 + 虚线添加钮），workflow 不再自带一套加 {{ }} 前缀的内联行。
 *  锚点 data-variable-row 供探针/测试读取两模式同源。 */
export function VariableSection({ rows, onChange, showMultiline }: VariableSectionProps): React.ReactElement {
  const { t } = useTranslation()
  const patch = (i: number, p: Partial<VariableRow>): void => onChange(rows.map((r, j) => (j === i ? { ...r, ...p } : r)))
  return (
    <div data-variable-section>
      <FieldLabel text={t('routineForm.varsLabel')} />
      {rows.map((r, i) => (
        <Space key={i} style={{ display: 'flex', marginBottom: 6 }} data-variable-row>
          <Input style={{ width: 110 }} value={r.key} placeholder={t('routineForm.varKeyPlaceholder')} onChange={(e) => patch(i, { key: e.target.value })} />
          <Input style={{ width: 120 }} value={r.label} placeholder={t('routineForm.varLabelPlaceholder')} onChange={(e) => patch(i, { label: e.target.value })} />
          <Input style={{ width: 140 }} value={r.default ?? ''} placeholder={t('routineForm.varDefaultPlaceholder')} onChange={(e) => patch(i, { default: e.target.value })} />
          {/* 必填 completes the variable loop on the authoring side: a required
              variable without a value refuses to run (RoutineRunModal enforces
              it on 立即运行, the runner gates every trigger; workflow's start
              form gates the same way). */}
          <Checkbox checked={!!r.required} onChange={(e) => patch(i, { required: e.target.checked })}>
            {t('routineForm.varRequired')}
          </Checkbox>
          {showMultiline && (
            <Checkbox checked={!!r.multiline} onChange={(e) => patch(i, { multiline: e.target.checked })}>
              {t('routineForm.varMultiline')}
            </Checkbox>
          )}
          <Button type="text" danger icon={<DeleteOutlined />} onClick={() => onChange(rows.filter((_, j) => j !== i))} />
        </Space>
      ))}
      <Button size="small" type="dashed" icon={<PlusOutlined />} onClick={() => onChange([...rows, { key: '', label: '' }])}>
        {t('routineForm.addVariable')}
      </Button>
    </div>
  )
}

/** 对话式任务的变量声明（VariableSection 的 routine 薄适配：读写
 *  draft.params）。向导「基本信息」步用它，workflow 侧直接用 VariableSection。 */
export function ParamsSection({ draft, onChange }: { draft: RoutineDraftState; onChange: (draft: RoutineDraftState) => void }): React.ReactElement {
  return <VariableSection rows={draft.params} onChange={(params) => onChange({ ...draft, params })} />
}

export function RoutineForm({ draft, onChange, appliedAssistantPatch, onUndoAssistantPatch, models, activeModelId }: RoutineFormProps): React.ReactElement {
  const { t } = useTranslation()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {appliedAssistantPatch && <RoutineAppliedBar applied={appliedAssistantPatch} onUndo={onUndoAssistantPatch} />}
      <div>
        <FieldLabel text={t('routineForm.nameLabel')} />
        <Input style={{ maxWidth: 480 }} value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} placeholder={t('routineForm.namePlaceholder')} autoFocus />
      </div>
      <div>
        <FieldLabel text={t('routineForm.descLabel')} />
        <Input style={{ maxWidth: 480 }} value={draft.description} onChange={(e) => onChange({ ...draft, description: e.target.value })} placeholder={t('routineForm.descPlaceholder')} />
      </div>
      <PromptContentSection draft={draft} onChange={onChange} />
            <BatchSection draft={draft} onChange={onChange} />
      <RunContextSection draft={draft} onChange={onChange} models={models} activeModelId={activeModelId} />
      <ScheduleSection draft={draft} onChange={onChange} />
      <TriggersSection draft={draft} onChange={onChange} />
    </div>
  )
}
