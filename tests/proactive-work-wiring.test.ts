// 主动工作（一）（2026-12-22）的接线钉子：各工作包跨了主进程、preload、渲染端
// 与两份语言文件，任何一处漏接在类型层都看不出来（它们靠字符串约定）。这里逐条
// 钉住：事件内容通道、网址触发器、数字同事、通知跳转，以及同日退役的两块
// （一句话创建入口、每日简报）确实不再有接线残留。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (...parts: string[]): string => readFileSync(join(__dirname, '..', ...parts), 'utf-8')
const main = (...parts: string[]): string => read('src', 'main', ...parts)
const renderer = (...parts: string[]): string => read('src', 'renderer', 'src', ...parts)

describe('event context: one channel from trigger to prompt', () => {
  it('the trigger door forwards a context and the runner appends it to the prompt', () => {
    expect(main('task', 'task-triggers.ts')).toContain("routineRunner.start(task.row, trigger, undefined, undefined, context ? { context } : undefined)")
    const runner = main('routine', 'routine-runner.ts')
    expect(runner).toContain('opts?: { context?: TriggerRunContext },')
    expect(runner).toContain('context: opts?.context,')
    expect(runner).toContain('prompt += `\\n\\n${renderTriggerContext(eventContext)}`')
    // The complete webhook body is saved into the run's workspace before the ask.
    expect(runner).toMatch(/saveContextAttachment\(workspaceDir, eventContext\)[\s\S]{0,200}renderTriggerContext\(eventContext\)/)
    expect(runner).toContain("join(workspaceDir, 'webhook')")
    // The pinned single-run registry line is untouched by this work.
    expect(runner.match(/activeSingleRuns\.delete\(/g)).toHaveLength(1)
  })

  it('the scheduler tick drives the URL poller and never lets it break the cron tick', () => {
    const scheduler = main('routine', 'routine-scheduler.ts')
    expect(scheduler).toMatch(/try \{\s*urlTriggerManager\.tick\(now\)\s*\} catch \(err\) \{/)
    expect(scheduler).toContain("import { urlTriggerManager } from '../task/url-watch'")
    expect(scheduler).toContain("launchWorkflowRun({ workflow: wf, trigger: 'schedule' })")
  })

  it('the poller fires through the same door and refuses private addresses at every hop', () => {
    const poller = main('task', 'url-watch.ts')
    expect(poller).toContain("taskTriggerManager.fireTrigger(key, 'url', ctx)")
    expect(poller).toContain('if (await isPrivate(target.hostname))')
    expect(poller).toContain("redirect: 'manual'")
    expect(poller).toContain('if (trigger.lastHash === undefined || trigger.lastHash === hash)')
  })
})

describe('digital colleague: an expert bound to a task', () => {
  it('the save whitelist carries expertId', () => {
    const handler = main('ipc', 'routine.handler.ts')
    expect(handler).toContain('expertId: input.expertId?.trim() || undefined,')
  })

  it('the runner binds the colleague before the first ask, only when the task names one', () => {
    expect(main('routine', 'routine-runner.ts')).toMatch(/if \(routine\.expertId\) \{\s*try \{\s*setConversationExpert\(convId, routine\.expertId\)/)
    // The task-run-context pin still holds: the runner never widens a run itself.
    expect(main('routine', 'routine-runner.ts')).not.toContain('setConversationApprovalMode(')
  })

  it('the wizard offers a colleague select and resolves proposed names', () => {
    const wizard = renderer('components', 'routine', 'TaskWizardPage.tsx')
    expect(wizard).toContain("data-routine-field=\"expert\"")
    expect(wizard).toContain('resolveExpertId: (name) => resolveExpertByName(experts, name)')
    expect(wizard).toContain('experts: experts.map((e) => ({ id: e.id, name: e.name })),')
    // The token never reaches the model: the snapshot strips it.
    expect(wizard).toContain("trigger.type === 'webhook' ? { type: 'webhook' } : trigger")
    const view = renderer('components', 'layout', 'ViewHost.tsx')
    expect(view).toContain('expertId={view.routineExpertId}')
  })
})

describe('retired the same day: the one-sentence entry and the daily brief', () => {
  it('the brief modules are gone and nothing seeds the task any more', () => {
    expect(existsSync(join(__dirname, '..', 'src', 'main', 'brief'))).toBe(false)
    expect(existsSync(join(__dirname, '..', 'src', 'shared', 'brief'))).toBe(false)
    expect(main('index.ts')).not.toContain('ensureBriefRoutine')
    for (const file of ['routine/routine-runner.ts', 'task/url-watch.ts', 'ipc/routine.handler.ts', 'storage/settings-store.ts']) {
      expect(main(file), file).not.toContain('daily-brief')
    }
    expect(read('src', 'shared', 'types', 'settings.ts')).not.toContain('briefSeeded')
    expect(main('storage', 'conversation.db.ts')).not.toContain('listOpenPlanTodos')
  })

  it('a data directory that launched the seeding build is swept at startup, before the scheduler ticks', () => {
    const index = main('index.ts')
    const sweep = index.indexOf('await retireSeededBrief()')
    expect(sweep).toBeGreaterThan(-1)
    expect(index.indexOf('routineScheduler.start()')).toBeGreaterThan(sweep)
    const retire = main('routine', 'brief-retirement.ts')
    // Only the app's own marker identifies a seeded task; a user-authored task never has it.
    expect(retire).toContain("routine.builtin === 'daily-brief'")
    // The same three steps as the delete button: file, run history, trigger sync.
    expect(retire).toContain('routineStore.remove(routine.id)')
    expect(retire).toContain('routineRunHistory.clearRoutine(routine.id, true)')
    expect(retire).toContain('taskTriggerManager.sync()')
  })

  it('the task center has neither the entry card nor the brief card, and the seed parameter is unwired', () => {
    const center = renderer('components', 'routine', 'RoutineCenter.tsx')
    expect(center).not.toContain('AssistEntry')
    expect(center).not.toContain('assistSentence')
    expect(center).not.toContain('builtin')
    expect(center).not.toContain('Brief')
    expect(center).toContain('cards.sort((a, b) => a.name.localeCompare(b.name))')
    expect(existsSync(join(__dirname, '..', 'src', 'renderer', 'src', 'components', 'routine', 'ProactivePanels.tsx'))).toBe(false)
    for (const file of ['navigation/types.ts', 'components/layout/ViewHost.tsx', 'components/routine/TaskWizardPage.tsx']) {
      expect(renderer(file), file).not.toContain('routineAssistSeed')
    }
    expect(renderer('components', 'routine', 'TaskWizardPage.tsx')).not.toContain('assistSeed')
  })
})

describe('notification → the task it announces', () => {
  it('the channel, the preload subscription and the bridge type agree', () => {
    expect(read('src', 'shared', 'ipc-channels.ts')).toContain("APP_NAVIGATE: 'app:navigate',")
    const preload = read('src', 'preload', 'index.ts')
    expect(preload).toContain('onAppNavigate: (callback: (view: AppNavigatePayload) => void): (() => void) => {')
    expect(preload).toContain('ipcRenderer.on(IPC_CHANNELS.APP_NAVIGATE, listener)')
    expect(read('src', 'shared', 'types', 'electron-bridge.ts')).toContain('onAppNavigate: (callback: (view: AppNavigatePayload) => void) => () => void')
  })

  it('a task notification names its run-history page, and the click sends it to the renderer', () => {
    expect(main('routine', 'routine-runner.ts')).toContain("{ kind: 'routines', runHistoryOf: routine.id },")
    const notify = main('system', 'notify.ts')
    expect(notify).toContain('win.webContents.send(IPC_CHANNELS.APP_NAVIGATE, navigate)')
    expect(notify).toContain('export function notify(title: string, body: string, navigate?: AppNavigatePayload): void')
    expect(renderer('App.tsx')).toContain('window.electronAPI.onAppNavigate((view) => { navigate(view) })')
  })
})

describe('task center surfaces and copy', () => {
  it('the colleague section is mounted and the webhook surfaces are re-exposed', () => {
    const center = renderer('components', 'routine', 'RoutineCenter.tsx')
    expect(center).toContain('<ColleaguesSection')
    expect(center).toContain("routineEditing: true, routineExpertId: expertId")
    // routine-params.test.ts pins: run-now goes through the hook, never the raw IPC.
    expect(center).not.toContain('electronAPI.routineRun(')
    expect(center).toContain('useRoutineRunNow(')
    expect(renderer('feature-flags.ts')).toContain('export const ROUTINE_WEBHOOK_UI = true')
    expect(renderer('components', 'routine', 'RoutineForm.tsx')).toContain("t('routineForm.triggerUrl')")
  })

  it('every new key exists in both locales', () => {
    const keys = [
      'colleaguesTitle', 'colleaguesNote', 'colleagueRuns24h',
      'colleagueRuns24hFailed', 'colleagueRuns24hNone', 'colleagueLastRun', 'colleagueAssign',
    ]
    const formKeys = [
      'triggerUrl', 'triggerUrlCaption', 'triggerUrlPlaceholder', 'triggerUrlInvalid', 'triggerUrlDaily',
      'triggerUrlHours', 'triggerUrlMinutes', 'expertLabel', 'expertNone',
    ]
    const taskKeys = ['validateUrlTriggerNoUrl', 'validateUrlTriggerInvalid']
    for (const file of ['zh.ts', 'en.ts']) {
      const source = renderer('i18n', 'locales', file)
      for (const key of [...keys, ...formKeys, ...taskKeys]) expect(source, `${file} lacks ${key}`).toMatch(new RegExp(`^\\s+${key}:`, 'm'))
      // The retired surfaces took their copy with them.
      for (const key of ['assistTitle', 'assistExample1', 'builtinTag', 'briefEnabledToast', 'briefEnableTitle']) {
        expect(source, `${file} still carries ${key}`).not.toMatch(new RegExp(`^\\s+${key}:`, 'm'))
      }
    }
  })
})
