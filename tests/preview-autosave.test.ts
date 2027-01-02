/**
 * Preview source editor autosave (2026-12-22, user「编辑文件后，能做自动保存吗」).
 *
 * Pure scheduler behavior with fake timers:
 *   - debounce coalesces rapid edits and unrelated store churn;
 *   - clean drafts / external-conflict banners never autosave;
 *   - a successful save followed by typing mid-flight schedules one more pass;
 *   - a failed save waits for the next edit (no retry loop);
 *   - dispose cancels pending timers.
 * Plus wiring scans for the store singleton + PreviewContent updateDraft hook.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createPreviewAutosaveScheduler,
  PREVIEW_AUTOSAVE_DELAY_MS,
  type PreviewAutosaveState,
} from '../src/renderer/src/components/preview/preview-autosave'
import { makeDraftFromDisk } from '../src/renderer/src/stores/preview-edit'

const ROOT = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const dirtyDraft = (content: string) => {
  const draft = makeDraftFromDisk('base\n')
  return { ...draft, content }
}

function makeState(content: string, external = false): PreviewAutosaveState {
  return {
    drafts: { '/ws/a.ts': dirtyDraft(content) },
    externalChanges: external ? { '/ws/a.ts': true } : {},
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createPreviewAutosaveScheduler', () => {
  it('debounces rapid edits and ignores unrelated store updates', async () => {
    vi.useFakeTimers()
    let state = makeState('one')
    const save = vi.fn(async () => true)
    const scheduler = createPreviewAutosaveScheduler({ getState: () => state, save })

    scheduler.sync()
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS - 1)
    expect(save).not.toHaveBeenCalled()

    // Second keystroke restarts the idle countdown.
    state = makeState('two')
    scheduler.sync(state)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS - 1)
    expect(save).not.toHaveBeenCalled()

    // A save-state / reload update with the SAME content must not push it out.
    scheduler.sync({ ...state, externalChanges: {} })
    await vi.advanceTimersByTimeAsync(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('/ws/a.ts')
  })

  it('skips clean drafts and conflict banners; clearing the banner resumes autosave', async () => {
    vi.useFakeTimers()
    const clean = makeDraftFromDisk('base\n')
    let state: PreviewAutosaveState = { drafts: { '/ws/a.ts': clean }, externalChanges: {} }
    const save = vi.fn(async () => true)
    const scheduler = createPreviewAutosaveScheduler({ getState: () => state, save })

    scheduler.sync()
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS * 3)
    expect(save).not.toHaveBeenCalled()

    state = makeState('edited', true)
    scheduler.sync(state)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS * 3)
    expect(save).not.toHaveBeenCalled()

    // 保留我的修改 — banner gone, dirty draft resumes on the same debounce.
    state = makeState('edited', false)
    scheduler.sync(state)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('typing while a save is in flight queues one follow-up save', async () => {
    vi.useFakeTimers()
    let state = makeState('first')
    let resolveFirst: (ok: boolean) => void = () => {}
    const save = vi.fn()
    save.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve
        }),
    )
    save.mockResolvedValue(true)
    const scheduler = createPreviewAutosaveScheduler({ getState: () => state, save })

    scheduler.sync()
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(1)

    // User keeps typing while writeFile is still awaiting.
    state = makeState('second')
    scheduler.sync(state)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(1)
    expect(scheduler.pendingPaths()).toEqual([])

    resolveFirst(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(scheduler.pendingPaths()).toEqual(['/ws/a.ts'])
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('a failed write does not retry until the next edit', async () => {
    vi.useFakeTimers()
    let state = makeState('broken')
    const save = vi.fn(async () => false)
    const scheduler = createPreviewAutosaveScheduler({ getState: () => state, save })

    scheduler.sync()
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS * 5)
    expect(save).toHaveBeenCalledTimes(1)

    state = makeState('fixed')
    scheduler.sync(state)
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it('dispose cancels a pending save and ignores later syncs', async () => {
    vi.useFakeTimers()
    const state = makeState('pending')
    const save = vi.fn(async () => true)
    const scheduler = createPreviewAutosaveScheduler({ getState: () => state, save })

    scheduler.sync()
    expect(scheduler.pendingPaths()).toEqual(['/ws/a.ts'])
    scheduler.dispose()
    expect(scheduler.pendingPaths()).toEqual([])
    scheduler.sync()
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS * 2)
    expect(save).not.toHaveBeenCalled()
  })
})

describe('wiring: autosave singleton + editor hook', () => {
  it('PreviewContent starts the scheduler on edit and keeps reloads seamless', () => {
    const content = src('src/renderer/src/components/preview/PreviewContent.tsx')
    expect(content).toContain("import { ensurePreviewAutosaveScheduler } from './preview-save'")
    const updateDraft = content.slice(content.indexOf('const updateDraft = useCallback'), content.indexOf('// Every freshly-read disk text'))
    expect(updateDraft).toContain('ensurePreviewAutosaveScheduler()')
    expect(updateDraft).toContain('st.setDraft(path, { ...entry, content: next })')
    // No skeleton flash on autosave/agent-write reload ticks.
    expect(content).toContain("setState((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }))")
    // 保留我的修改 hands the fresh external text to the expectContent gate so
    // autosave does not immediately re-raise the same conflict banner.
    expect(content).toContain('keepDraftOverExternalDisk(draft, diskText)')
    expect(content).toContain('<ConflictBanner path={path} diskText={state.text} />')
  })

  it('preview-save subscribes drafts+externalChanges, queues per path, and preserves mid-save typing', () => {
    const save = src('src/renderer/src/components/preview/preview-save.ts')
    expect(save).toContain('usePreviewPaneStore.subscribe')
    expect(save).toContain('state.drafts === prev.drafts && state.externalChanges === prev.externalChanges')
    expect(save).toContain('const saveQueues = new Map<string, Promise<boolean>>()')
    expect(save).toContain('adoptSavedDraft(latestWithWritten, writtenContent, serialized)')
    expect(save).toContain('after.setSaveState(path, stillDirty ? null : \'saved\')')
    expect(save).toContain('save: (path) => savePreviewDraft(path)')
    expect(save).toContain('export function ensurePreviewAutosaveScheduler')
    const pane = src('src/renderer/src/components/preview/PreviewPane.tsx')
    expect(pane).toContain('ensurePreviewAutosaveScheduler()')
    expect(pane).toContain('export function dirtyDraftPaths')
    expect(pane).toContain('export async function savePreviewDraft')
    expect(pane).toContain('export async function saveAllPreviewDrafts')
  })
})
