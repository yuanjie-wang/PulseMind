// ── Run-now parameter dialog (例行任务 · 立即运行) ──
// The one entry point for starting a routine by hand, shared by the card grid,
// the run workspace and the welcome page. A routine WITHOUT params runs
// directly; one WITH params opens this dialog first — prefilled with the
// defaults, required fields enforced before 运行 lights up. Scheduled runs are
// untouched: they never had a user to ask and always run the defaults.
//
// The hook (useRoutineRunNow) owns the decision and the IPC so no caller can
// bypass the dialog by calling routineRun directly; the modal is just the form.

import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Input, Modal } from 'antd'
import { notify, notifyFailure } from '../../utils/notify'
import { useTranslation } from '../../i18n/useTranslation'
import { missingRequiredParamKeys } from '../../../../shared/routine/params'
import { effectiveRunTimeoutMinutes } from '../../../../shared/routine/batch'
import type { Routine } from '../../../../shared/types/routine'

export interface RoutineRunModalProps {
  /** The routine waiting for its parameter values (null = nothing pending). */
  routine: Routine | null
  open: boolean
  onClose: () => void
  /** Called with the collected values once the user confirms. */
  onRun: (routine: Routine, values: Record<string, string>) => void
}

export function RoutineRunModal({ routine, open, onClose, onRun }: RoutineRunModalProps): React.ReactElement {
  const { t } = useTranslation()
  // 每次打开都从默认值起（user 2026-12-07「运行弹窗开场闪上一轮的参数」）：
  // 旧实现在开窗动画结束后才重置（afterOpenChange），首帧画的是上一轮半填的
  // 值。现在不动 effect——宿主 hook（useRoutineRunNow）给本组件按开窗序号
  // 发 key，open 那一帧整体重挂，惰性初始化器读到的就是这一次的任务：
  // 首帧即默认值，关闭即丢草稿，中途任务列表轮询也碰不到已挂载的状态。
  const [values, setValues] = useState<Record<string, string>>(() => {
    const initial: Record<string, string> = {}
    for (const p of routine?.params ?? []) initial[p.key] = p.default ?? ''
    return initial
  })

  const missing = routine ? missingRequiredParamKeys(routine, values) : []

  return (
    <Modal
      title={routine ? t('routine.runModalTitle', { name: routine.name }) : ''}
      open={open}
      onCancel={onClose}
      onOk={() => routine && onRun(routine, values)}
      width={440}
      cancelText={t('common.cancel')}
      okText={t('routine.run')}
      okButtonProps={{ disabled: missing.length > 0 }}
      focusable={{ focusTriggerAfterClose: false }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingTop: 4 }}>
        <div style={{ fontSize: 12, color: 'var(--pm-text-muted)' }}>{t('routine.runModalHint')}</div>
        {/* The task's 最长执行时长 bounds a single run (resolved top-level
            config → batch-resident legacy → default), so say so where the run
            is started — a task whose ceiling is 60 minutes should not read as
            the built-in 15, and a task on the default should still say so.
            0 = 永不超时 (2026-11-23) gets its own sentence: printing
            「0 分钟」 would read as the opposite of what it does. */}
        {routine != null && (
          <div style={{ fontSize: 12, color: 'var(--pm-text-muted)' }} data-run-timeout>
            {effectiveRunTimeoutMinutes(routine) === 0
              ? t('routine.runModalTimeoutNever')
              : t('routine.runModalTimeout', { minutes: effectiveRunTimeoutMinutes(routine) })}
          </div>
        )}
        {(routine?.params ?? []).map((p) => {
          const value = values[p.key] ?? ''
          const blank = value.trim() === ''
          return (
            <div key={p.key}>
              <div style={{ marginBottom: 6, fontSize: 13 }}>
                {p.required && <span style={{ color: '#ff4d4f', marginRight: 2 }}>*</span>}
                {p.label || p.key}
              </div>
              <Input
                value={value}
                status={p.required && blank ? 'error' : undefined}
                onChange={(e) => setValues((prev) => ({ ...prev, [p.key]: e.target.value }))}
                placeholder={p.default ? t('routine.runModalDefaultPlaceholder', { value: p.default }) : t('routine.runModalOptionalPlaceholder')}
              />
            </div>
          )
        })}
      </div>
    </Modal>
  )
}

/** Shared 立即运行 entry: no params → run straight away; params → collect them
 *  in the dialog first. Owns the IPC call and both notifications so every
 *  surface behaves identically. */
export function useRoutineRunNow(onStarted?: (routine: Routine) => void): {
  runNow: (routine: Routine) => void
  modal: React.ReactElement
} {
  const { t } = useTranslation()
  const [pending, setPending] = useState<Routine | null>(null)
  const [open, setOpen] = useState(false)
  // 开窗序号：作为 modal 的 key，每次 open 整体重挂（见 RoutineRunModal 内注）。
  const [openSeq, setOpenSeq] = useState(0)
  // Latest-callback ref: callers pass inline arrows (navigation jumps); the
  // launch closure must not go stale between render and click.
  const onStartedRef = useRef(onStarted)
  useEffect(() => {
    onStartedRef.current = onStarted
  })

  const launch = useCallback(
    (routine: Routine, values?: Record<string, string>) => {
      void window.electronAPI
        .routineRun(routine.id, values)
        .then(() => {
          notify.success(t('routine.runStarted', { name: routine.name }))
          onStartedRef.current?.(routine)
        })
        .catch((err) => notifyFailure('routine.run', err, t('notify.runFailed')))
    },
    [t],
  )

  const runNow = useCallback(
    (routine: Routine) => {
      if ((routine.params?.length ?? 0) === 0) launch(routine)
      else {
        setPending(routine)
        setOpenSeq((n) => n + 1)
        setOpen(true)
      }
    },
    [launch],
  )

  const modal = (
    <RoutineRunModal
      key={openSeq}
      routine={pending}
      open={open}
      onClose={() => setOpen(false)}
      onRun={(routine, values) => {
        setOpen(false)
        launch(routine, values)
      }}
    />
  )
  return { runNow, modal }
}
