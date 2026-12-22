// ── Routine form model ──
// Pure logic behind the routine editor's form: the draft state shape, drafts
// to/from stored routines, save validation and the IPC payload assembly, plus
// merging an assistant proposal into the draft. No React — importable from
// tests. The view lives in RoutineForm.tsx.

import { checkCron } from '../../../../shared/schedule/cron'
import { checkWorkspacePathFormat } from '../../../../shared/workspace-path'
import { configToCron, parseCronToConfig } from '../../utils/schedule-builder'
import type { ScheduleConfig } from '../../utils/schedule-builder'
import type { RoutineAssistantPatch } from './routine-assist'
import type { SandboxApprovalMode } from '../../../../shared/sandbox/policy'
import { normalizeUrlTriggerUrl } from '../../../../shared/task/url-trigger'
import type { Routine, RoutineBatchConfig, RoutineTrigger, RoutineWebhookTrigger } from '../../../../shared/types/routine'

/** The translator the save-path helpers take — the `t` of `useTranslation`, or
 *  any `(path, values?) => string`. This module is pure logic with no hook access,
 *  so the view hands its `t` in; a caller that passes none gets the same zh
 *  literals the module shipped before the dictionary took these strings over
 *  (kept byte-identical with the dictionary — pinned by tests/i18n-hardcoded-strings). */
export type RoutineTranslate = (path: string, values?: Record<string, string | number>) => string

/** The translated text, or the zh literal when the caller supplied no translator. */
function textOf(t: RoutineTranslate | undefined, path: string, fallback: string): string {
  return t ? t(path) : fallback
}

export interface RoutineDraftState {
  id?: string
  name: string
  description: string
  prompt: string
  scheduleEnabled: boolean
  sched: ScheduleConfig
  catchUp: 'once' | 'skip'
  enabled: boolean
  sourceConversationId?: string
  params: Array<{ key: string; label: string; required?: boolean; default?: string }>
  /** Run context (user 2026-09-21): absent = the conversation-default behavior
   *  (a minted session folder / the unattended approval level / the active
   *  profile at run time). The assistant never fills these — paths and models
   *  are the user's to pick — but its patches must not blank them either. */
  workspaceDir?: string
  approvalMode?: SandboxApprovalMode
  profileId?: string
  /** 负责的同事 (2026-12-22): an expert profile id, absent = no persona. The
   *  assistant may fill it (by name, resolved against the expert list by the
   *  wizard) — unlike paths and models, a persona is exactly what a sentence
   *  such as 「让周报助理…」 is about. */
  expertId?: string
  /** 任务最长执行时长（分钟，2026-11-17 从 batch.timeoutMinutes 提升为任务级；
   *  0 = 永不超时，2026-11-23）；absent = batch 寄居旧值兼容回落，再缺 = 默认 15。 */
  timeoutMinutes?: number
  /** Batch mode over a CSV (PLAN-routine-batch); absent = a single-run task.
   *  Like the run context, the assistant never touches it, and its patches
   *  never blank it (applyAssistantPatch spreads the current draft). */
  batch?: RoutineBatchConfig
  /** Event triggers (PLAN-routine-triggers M1). Webhook tokens NEVER ride the
   *  draft from the user — the store mints/keeps them main-side; the form
   *  reads the stored value back for display after save. */
  triggers?: RoutineTrigger[]
}

const DEFAULT_TIME = '09:00'

export const SCHED_DEFAULTS: Record<'daily' | 'weekly' | 'monthly' | 'interval', ScheduleConfig> = {
  daily: { kind: 'daily', time: DEFAULT_TIME },
  weekly: { kind: 'weekly', weekdays: [1], time: DEFAULT_TIME },
  monthly: { kind: 'monthly', day: 1, time: DEFAULT_TIME },
  interval: { kind: 'interval', unit: 'hour', every: 1 },
}

export const EMPTY_DRAFT: RoutineDraftState = {
  name: '', description: '', prompt: '', scheduleEnabled: false,
  sched: SCHED_DEFAULTS.daily, catchUp: 'once', enabled: true, params: [],
}

/** Draft schedule fields for a stored cron; unparseable expressions land in
 *  the custom editor so they survive a round-trip. */
export function draftScheduleFromCron(cron: string): Pick<RoutineDraftState, 'scheduleEnabled' | 'sched'> {
  return cron ? { scheduleEnabled: true, sched: parseCronToConfig(cron) } : { scheduleEnabled: false, sched: SCHED_DEFAULTS.daily }
}

/** Prefill the editor draft from a stored routine. */
export function routineToDraft(routine: Routine): RoutineDraftState {
  return {
    id: routine.id,
    name: routine.name,
    description: routine.description,
    prompt: routine.prompt,
    ...draftScheduleFromCron(routine.schedule?.cron ?? ''),
    catchUp: routine.schedule?.catchUp ?? 'once',
    enabled: routine.enabled,
    sourceConversationId: routine.sourceConversationId,
    params: routine.params ?? [],
    workspaceDir: routine.workspaceDir,
    approvalMode: routine.approvalMode,
    profileId: routine.profileId,
    expertId: routine.expertId,
    timeoutMinutes: routine.timeoutMinutes,
    batch: routine.batch,
    triggers: routine.triggers,
  }
}

/** First validation error, or null when the draft is saveable. `t` localizes the
 *  form's own messages (the workspace-path error below comes from the shared
 *  path validator and is returned as-is). */
export function validateDraft(draft: RoutineDraftState, t?: RoutineTranslate): string | null {
  const dir = draft.workspaceDir?.trim()
  if (dir) {
    const pathError = checkWorkspacePathFormat(dir)
    if (pathError) return pathError
  }
  const fileTrigger = draft.triggers?.find((trigger) => trigger.type === 'file')
  if (fileTrigger && fileTrigger.paths.every((p) => !p.trim())) {
    return textOf(t, 'task.validateFileTriggerNoPath', '文件触发已启用，但监听路径为空')
  }
  const urlTrigger = draft.triggers?.find((trigger) => trigger.type === 'url')
  if (urlTrigger) {
    if (!urlTrigger.url.trim()) return textOf(t, 'task.validateUrlTriggerNoUrl', '网页触发已启用，但网址为空')
    // The store would silently drop an unusable address (normalizeTriggers);
    // the save refuses instead, so the task never ends up without the trigger
    // the user believes it has.
    if (normalizeUrlTriggerUrl(urlTrigger.url) === undefined) {
      return textOf(t, 'task.validateUrlTriggerInvalid', '网页触发的地址无效：请填写不含账号密码的 http(s) 网页地址')
    }
  }
  if (!draft.scheduleEnabled) return null
  if (draft.sched.kind === 'custom' && !checkCron(draft.sched.cron).valid) {
    return textOf(t, 'task.validateCronInvalid', 'cron 表达式无效')
  }
  if (draft.sched.kind === 'weekly' && draft.sched.weekdays.length === 0) {
    return textOf(t, 'task.validateWeekdayRequired', '请至少选择一个星期')
  }
  return null
}

/** Assemble the payload for routineCreate / routineUpdate. An empty name saves
 *  as the default one (`t` localizes it). */
export function draftToRoutineInput(draft: RoutineDraftState, t?: RoutineTranslate): Partial<Routine> {
  const cron = draft.scheduleEnabled ? configToCron(draft.sched) : ''
  return {
    name: draft.name.trim() || textOf(t, 'task.defaultName', '未命名任务'),
    description: draft.description,
    prompt: draft.prompt,
    enabled: draft.enabled,
    sourceConversationId: draft.sourceConversationId,
    params: draft.params.filter((p) => p.key.trim()),
    schedule: cron ? { cron, catchUp: draft.catchUp } : undefined,
    workspaceDir: draft.workspaceDir?.trim() || undefined,
    approvalMode: draft.approvalMode,
    profileId: draft.profileId?.trim() || undefined,
    expertId: draft.expertId?.trim() || undefined,
    // Undefined = "use the default" — the main-side normalizeInput drops absent.
    timeoutMinutes: draft.timeoutMinutes,
    // csvPath is trimmed/blank-dropped main-side (normalizeBatchConfig); an
    // empty path here simply saves as "not configured".
    batch: draft.batch?.csvPath?.trim() ? draft.batch : undefined,
    // Token minting/clamping happen in the store's write normalizer; the form
    // passes triggers through verbatim (an unsaved webhook trigger arrives
    // without a token and gets one on create).
    triggers: draft.triggers?.length ? draft.triggers : undefined,
  }
}

/** Find the colleague a proposal names. An exact (trimmed, case-insensitive)
 *  name wins; otherwise the one expert whose name contains the proposal; an
 *  ambiguous or unknown name resolves to nothing — the form never guesses
 *  which colleague a sentence meant. */
export function resolveExpertByName(experts: Array<{ id: string; name: string }>, name: string): string | undefined {
  const wanted = name.trim().toLowerCase()
  if (!wanted) return undefined
  const exact = experts.find((e) => e.name.trim().toLowerCase() === wanted)
  if (exact) return exact.id
  const partial = experts.filter((e) => e.name.trim().toLowerCase().includes(wanted))
  return partial.length === 1 ? partial[0].id : undefined
}

/** Merge an assistant proposal into the current draft. Only fields the
 *  proposal actually carries are overwritten (an empty proposal never blanks
 *  the form); the cron switches the schedule editor through the same
 *  friendly-fields path as a stored routine. `resolveExpertId` maps a proposed
 *  colleague's display name to an expert id (the wizard owns the list); a name
 *  it cannot resolve leaves the draft's colleague alone. */
export function applyAssistantPatch(
  proposed: RoutineAssistantPatch,
  current: RoutineDraftState,
  opts: { resolveExpertId?: (name: string) => string | undefined } = {},
): RoutineDraftState {
  const next: RoutineDraftState = {
    ...current,
    name: proposed.name?.trim() || current.name,
    description: proposed.description ?? current.description,
    prompt: proposed.prompt?.trim() || current.prompt,
  }
  if (proposed.cron?.trim()) Object.assign(next, draftScheduleFromCron(proposed.cron.trim()))
  if (proposed.params && proposed.params.length > 0) {
    next.params = proposed.params.map((p) => ({
      key: p.key,
      label: p.label || p.key,
      ...(p.required != null ? { required: p.required } : {}),
      ...(p.default != null ? { default: p.default } : {}),
    }))
  }
  // 「当…就…」: each proposed kind replaces the draft's trigger of that kind
  // and leaves the others alone — a proposal of a file trigger must not
  // silently switch off the webhook the user turned on by hand.
  if (proposed.triggers && proposed.triggers.length > 0) {
    let triggers: RoutineTrigger[] = current.triggers ?? []
    for (const proposedTrigger of proposed.triggers) {
      const rest = triggers.filter((t) => t.type !== proposedTrigger.type)
      if (proposedTrigger.type === 'webhook') {
        // The token never comes from the assistant: an existing one is kept
        // (same endpoint identity), a new trigger gets one from the store.
        const existing = triggers.find((t): t is RoutineWebhookTrigger => t.type === 'webhook')
        triggers = [...rest, { type: 'webhook', token: existing?.token ?? '' }]
      } else {
        // File and URL proposals already carry the stored shape (no token, no
        // runtime state), so they land as proposed.
        triggers = [...rest, { ...proposedTrigger }]
      }
    }
    next.triggers = triggers
  }
  if (typeof proposed.timeoutMinutes === 'number') next.timeoutMinutes = proposed.timeoutMinutes
  if (proposed.expert) {
    const expertId = opts.resolveExpertId?.(proposed.expert)
    if (expertId) next.expertId = expertId
  }
  return next
}
