// 一句话创建「当…就…」规则（2026-12-22 主动工作（一））：表单助手能提议的
// 新字段（触发器、超时、负责的同事）如何被校验、如何合并进草稿、如何进入保存
// 载荷。纯逻辑——routine-assist.ts 与 routine-form-model.ts 都不依赖 React。

import { describe, expect, it } from 'vitest'
import { ROUTINE_ASSIST_SPEC, sanitizeRoutinePatch } from '../src/renderer/src/components/routine/routine-assist'
import type { RoutineAssistantPatch } from '../src/renderer/src/components/routine/routine-assist'
import {
  applyAssistantPatch,
  draftToRoutineInput,
  EMPTY_DRAFT,
  resolveExpertByName,
  routineToDraft,
  validateDraft,
} from '../src/renderer/src/components/routine/routine-form-model'
import type { RoutineDraftState } from '../src/renderer/src/components/routine/routine-form-model'
import { duplicateTriggers } from '../src/renderer/src/components/routine/task-copy'
import type { Routine } from '../src/shared/types/routine'

const EXPERTS = [
  { id: 'e-weekly', name: '周报助理' },
  { id: 'e-comp', name: '竞品观察员' },
  { id: 'e-a', name: '数据同事' },
  { id: 'e-b', name: '数据同事（财务）' },
]

describe('sanitizeRoutinePatch: triggers, timeout, expert', () => {
  it('keeps a file trigger with trimmed, non-empty paths and a clamped debounce', () => {
    const patch = sanitizeRoutinePatch({ triggers: [{ type: 'file', paths: [' /a/invoices ', '', '/b'], debounceMs: 10 }] })!
    expect(patch.triggers).toEqual([{ type: 'file', paths: ['/a/invoices', '/b'], debounceMs: 1000 }])
  })

  it('normalizes a url trigger with the store rule and drops an unusable one', () => {
    const ok = sanitizeRoutinePatch({ triggers: [{ type: 'url', url: ' https://example.com/x ', intervalMinutes: 3 }] })!
    expect(ok.triggers).toEqual([{ type: 'url', url: 'https://example.com/x', intervalMinutes: 15 }])
    expect(sanitizeRoutinePatch({ triggers: [{ type: 'url', url: 'example.com' }] })).toBeNull()
  })

  it('a webhook proposal carries no token', () => {
    const patch = sanitizeRoutinePatch({ triggers: [{ type: 'webhook', token: 'invented-by-the-model' }] })!
    expect(patch.triggers).toEqual([{ type: 'webhook' }])
  })

  it('keeps the first proposal of a kind and ignores unknown kinds', () => {
    const patch = sanitizeRoutinePatch({
      triggers: [{ type: 'webhook' }, { type: 'webhook' }, { type: 'cron', cron: '* * * * *' }, { type: 'file' }],
    })!
    expect(patch.triggers).toEqual([{ type: 'webhook' }])
  })

  it('a trigger list that is not an array contributes nothing', () => {
    expect(sanitizeRoutinePatch({ triggers: 'file:/a' })).toBeNull()
    expect(sanitizeRoutinePatch({ triggers: [{ type: 'file', paths: 'not-an-array' }] })).toBeNull()
  })

  it('accepts a whole-minute timeout in range and drops anything else', () => {
    expect(sanitizeRoutinePatch({ timeoutMinutes: 20 })?.timeoutMinutes).toBe(20)
    expect(sanitizeRoutinePatch({ timeoutMinutes: 0 })?.timeoutMinutes).toBe(0)
    expect(sanitizeRoutinePatch({ timeoutMinutes: 12.6 })?.timeoutMinutes).toBe(13)
    expect(sanitizeRoutinePatch({ timeoutMinutes: 999 })).toBeNull()
    expect(sanitizeRoutinePatch({ timeoutMinutes: -1 })).toBeNull()
    expect(sanitizeRoutinePatch({ timeoutMinutes: '20' })).toBeNull()
  })

  it('keeps a trimmed colleague name and drops a blank one', () => {
    expect(sanitizeRoutinePatch({ expert: '  周报助理 ' })?.expert).toBe('周报助理')
    expect(sanitizeRoutinePatch({ expert: '   ' })).toBeNull()
  })

  it('the five original fields still sanitize and combine with the new ones', () => {
    const patch = sanitizeRoutinePatch({ name: '发票整理', prompt: '整理 {{dir}}', cron: '0 9 * * 1', triggers: [{ type: 'url', url: 'https://example.com' }], expert: '周报助理' })!
    expect(patch).toMatchObject({ name: '发票整理', prompt: '整理 {{dir}}', cron: '0 9 * * 1', expert: '周报助理' })
    expect(patch.triggers).toHaveLength(1)
  })

  it('the assistant prompt advertises the new fields in both languages', () => {
    const keys = ROUTINE_ASSIST_SPEC.fields.map((f) => f.key)
    expect(keys).toEqual(expect.arrayContaining(['name', 'description', 'prompt', 'cron', 'params', 'triggers', 'timeoutMinutes', 'expert']))
    expect(ROUTINE_ASSIST_SPEC.fields.every((f) => typeof f.labelEn === 'string' && f.labelEn.length > 0)).toBe(true)
    expect(ROUTINE_ASSIST_SPEC.rules.some((r) => r.includes('当…就…'))).toBe(true)
    expect(ROUTINE_ASSIST_SPEC.rulesEn?.some((r) => r.includes('when X, do Y'))).toBe(true)
  })
})

const withTriggers = (triggers: RoutineDraftState['triggers'], extra: Partial<RoutineDraftState> = {}): RoutineDraftState => ({
  ...EMPTY_DRAFT, name: '发票整理', prompt: 'p', ...extra, triggers,
})

describe('applyAssistantPatch: triggers, timeout, colleague', () => {
  it('a proposed file trigger lands in an empty draft', () => {
    const next = applyAssistantPatch({ triggers: [{ type: 'file', paths: ['/Users/me/Downloads'] }] }, withTriggers(undefined))
    expect(next.triggers).toEqual([{ type: 'file', paths: ['/Users/me/Downloads'] }])
  })

  it('a proposed kind replaces only its own kind — the webhook the user set stays, token intact', () => {
    const current = withTriggers([{ type: 'webhook', token: 'tok-kept' }, { type: 'file', paths: ['/old'] }])
    const next = applyAssistantPatch({ triggers: [{ type: 'url', url: 'https://example.com', intervalMinutes: 60 }] }, current)
    expect(next.triggers).toEqual([{ type: 'webhook', token: 'tok-kept' }, { type: 'file', paths: ['/old'] }, { type: 'url', url: 'https://example.com', intervalMinutes: 60 }])
    const replaced = applyAssistantPatch({ triggers: [{ type: 'file', paths: ['/new'] }] }, current)
    expect(replaced.triggers).toEqual([{ type: 'webhook', token: 'tok-kept' }, { type: 'file', paths: ['/new'] }])
  })

  it('a proposed webhook re-proposal keeps the stored token; a first one gets an empty one for the store to mint', () => {
    const kept = applyAssistantPatch({ triggers: [{ type: 'webhook' }] }, withTriggers([{ type: 'webhook', token: 'tok-kept' }]))
    expect(kept.triggers).toEqual([{ type: 'webhook', token: 'tok-kept' }])
    const fresh = applyAssistantPatch({ triggers: [{ type: 'webhook' }] }, withTriggers(undefined))
    expect(fresh.triggers).toEqual([{ type: 'webhook', token: '' }])
  })

  it('a proposed url trigger replaces the old one without inheriting its poll history', () => {
    const current = withTriggers([{ type: 'url', url: 'https://example.com/a', lastHash: 'h', lastCheckedAt: 'c', lastChangedAt: 'x', intervalMinutes: 30 }])
    const next = applyAssistantPatch({ triggers: [{ type: 'url', url: 'https://example.com/b', intervalMinutes: 120 }] }, current)
    expect(next.triggers).toEqual([{ type: 'url', url: 'https://example.com/b', intervalMinutes: 120 }])
  })

  it('sets the timeout when proposed and leaves it alone otherwise', () => {
    expect(applyAssistantPatch({ timeoutMinutes: 45 }, withTriggers(undefined)).timeoutMinutes).toBe(45)
    expect(applyAssistantPatch({ name: 'x' }, withTriggers(undefined, { timeoutMinutes: 30 })).timeoutMinutes).toBe(30)
  })

  it('resolves a proposed colleague by name; unknown or ambiguous names change nothing', () => {
    const resolve = (name: string) => resolveExpertByName(EXPERTS, name)
    expect(applyAssistantPatch({ expert: '周报助理' }, EMPTY_DRAFT, { resolveExpertId: resolve }).expertId).toBe('e-weekly')
    expect(applyAssistantPatch({ expert: '数据同事' }, EMPTY_DRAFT, { resolveExpertId: resolve }).expertId).toBe('e-a')
    // No resolver (the roster failed to load): the proposal is parked, not guessed.
    expect(applyAssistantPatch({ expert: '周报助理' }, EMPTY_DRAFT).expertId).toBeUndefined()
    const bound = applyAssistantPatch({ expert: '不存在的人' }, { ...EMPTY_DRAFT, expertId: 'e-comp' }, { resolveExpertId: resolve })
    expect(bound.expertId).toBe('e-comp')
  })
})

describe('resolveExpertByName', () => {
  it('exact (case-insensitive, trimmed) wins, a unique partial match follows, the rest resolve to nothing', () => {
    expect(resolveExpertByName(EXPERTS, ' 周报助理 ')).toBe('e-weekly')
    expect(resolveExpertByName(EXPERTS, '观察员')).toBe('e-comp')
    expect(resolveExpertByName(EXPERTS, '数据同事（财务）')).toBe('e-b')
    expect(resolveExpertByName(EXPERTS, '同事')).toBeUndefined() // 数据同事 matches two
    expect(resolveExpertByName(EXPERTS, '')).toBeUndefined()
    expect(resolveExpertByName([], '周报助理')).toBeUndefined()
  })
})

describe('draft ↔ routine payload', () => {
  const routine: Routine = {
    id: 'r1', name: '发票整理', description: '', prompt: 'p', enabled: true, createdAt: '', updatedAt: '',
    expertId: 'e-weekly', builtin: 'daily-brief', triggers: [{ type: 'url', url: 'https://example.com', intervalMinutes: 60, lastHash: 'h' }],
  }

  it('the draft reads back the colleague and the save payload carries it', () => {
    expect(routineToDraft(routine).expertId).toBe('e-weekly')
    const input = draftToRoutineInput({ ...routineToDraft(routine), expertId: '  e-comp ' })
    expect(input.expertId).toBe('e-comp')
    expect(draftToRoutineInput(EMPTY_DRAFT).expertId).toBeUndefined()
  })

  it('a blank colleague saves as unassigned', () => {
    expect(draftToRoutineInput({ ...EMPTY_DRAFT, expertId: '   ' }).expertId).toBeUndefined()
  })
})

describe('validateDraft: url trigger', () => {
  const translate = (path: string) => (path === 'task.validateUrlTriggerNoUrl' ? 'URL-missing' : path === 'task.validateUrlTriggerInvalid' ? 'URL-invalid' : path)

  it('refuses an empty or unusable address and passes a valid one', () => {
    expect(validateDraft(withTriggers([{ type: 'url', url: '  ' }]), translate)).toBe('URL-missing')
    expect(validateDraft(withTriggers([{ type: 'url', url: 'ftp://example.com' }]), translate)).toBe('URL-invalid')
    expect(validateDraft(withTriggers([{ type: 'url', url: 'https://u:p@example.com' }]), translate)).toBe('URL-invalid')
    expect(validateDraft(withTriggers([{ type: 'url', url: 'https://example.com/a' }]), translate)).toBeNull()
  })

  it('without a translator the message is the zh literal', () => {
    expect(validateDraft(withTriggers([{ type: 'url', url: '' }]))).toBe('网页触发已启用，但网址为空')
  })
})

describe('duplicateTriggers: url copies start from scratch', () => {
  it('drops the poll history, keeps the address and the interval', () => {
    expect(duplicateTriggers([{ type: 'url', url: 'https://example.com', intervalMinutes: 30, lastHash: 'h', lastCheckedAt: 'c', lastChangedAt: 'x' }])).toEqual([
      { type: 'url', url: 'https://example.com', intervalMinutes: 30 },
    ])
  })
})

describe('RoutineAssistantPatch typing', () => {
  it('a patch may carry only new-style fields', () => {
    const patch: RoutineAssistantPatch = { triggers: [{ type: 'webhook' }], timeoutMinutes: 0, expert: '周报助理' }
    expect(patch.triggers).toHaveLength(1)
  })
})
