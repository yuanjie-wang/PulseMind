/**
 * Preview save runtime path (2026-12-22 autosave companion): the pure scheduler
 * lives in preview-autosave.test.ts; this file drives preview-save.ts itself
 * against the real store with a fake window.electronAPI.
 *
 * Pins:
 *   - typing while writeFile is in flight is preserved (content stays newer,
 *     baseline/diskText advance to what was actually written, still dirty);
 *   - concurrent saves for one path queue instead of writing stale bytes, and
 *     a queued save that arrives clean is a no-op (no duplicate write);
 *   - failures set the error state and bump reload;
 *   - the autosave singleton wires edit → debounce → writeFile → saved state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('antd', () => ({ message: { error: vi.fn(), info: vi.fn() } }))

import { usePreviewPaneStore } from '../src/renderer/src/stores/previewPaneStore'
import { isDirty, keepDraftOverExternalDisk, makeDraftFromDisk } from '../src/renderer/src/stores/preview-edit'
import {
  ensurePreviewAutosaveScheduler,
  resetPreviewAutosaveForTests,
  savePreviewDraft,
} from '../src/renderer/src/components/preview/preview-save'
import { PREVIEW_AUTOSAVE_DELAY_MS } from '../src/renderer/src/components/preview/preview-autosave'
import {
  resetEditorSettingsCacheForTests,
  setEditorSettings,
} from '../src/renderer/src/stores/editorSettingsStore'

const PATH = '/ws/a.ts'
const originalWindow = (globalThis as { window?: unknown }).window

function dirtyDraft(content: string) {
  return { ...makeDraftFromDisk('base\n'), content }
}

function setWindowElectronAPI(writeFile: unknown): void {
  ;(globalThis as { window?: unknown }).window = { electronAPI: { writeFile } }
}

beforeEach(() => {
  resetPreviewAutosaveForTests()
  resetEditorSettingsCacheForTests()
  usePreviewPaneStore.setState({
    workspaceDir: '/ws',
    workspaceDirs: [],
    drafts: {},
    saveStates: {},
    reloadTicks: {},
    externalChanges: {},
    tabsByConversation: {},
    activeByConversation: {},
    agentDiffCaptures: {},
  })
})

afterEach(() => {
  resetPreviewAutosaveForTests()
  vi.useRealTimers()
  if (originalWindow === undefined) {
    delete (globalThis as { window?: unknown }).window
  } else {
    ;(globalThis as { window?: unknown }).window = originalWindow
  }
})

describe('savePreviewDraft runtime', () => {
  it('preserves typing that lands while writeFile is awaiting', async () => {
    let resolveWrite: (value: { success: boolean }) => void = () => {}
    const writeFile = vi.fn(
      () =>
        new Promise<{ success: boolean }>((resolve) => {
          resolveWrite = resolve
        }),
    )
    setWindowElectronAPI(writeFile)
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('first\n'))

    const pending = savePreviewDraft(PATH)
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(usePreviewPaneStore.getState().saveStates[PATH]).toBe('saving')

    const current = usePreviewPaneStore.getState().drafts[PATH]
    usePreviewPaneStore.getState().setDraft(PATH, { ...current, content: 'second\n' })
    resolveWrite({ success: true })
    await expect(pending).resolves.toBe(true)

    const after = usePreviewPaneStore.getState()
    const draft = after.drafts[PATH]
    expect(draft.content).toBe('second\n')
    expect(draft.baseline).toBe('first\n')
    expect(draft.diskText).toBe('first\n')
    expect(isDirty(draft)).toBe(true)
    // Still dirty ⇒ show 未保存 (null), not 已保存.
    expect(after.saveStates[PATH]).toBeUndefined()
    expect(after.reloadTicks[PATH]).toBe(1)
  })

  it('queues same-path saves; a queued clean save does not write twice', async () => {
    let resolveFirst: (value: { success: boolean }) => void = () => {}
    const writeFile = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ success: boolean }>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValue({ success: true })
    setWindowElectronAPI(writeFile)
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('one\n'))

    const first = savePreviewDraft(PATH)
    const second = savePreviewDraft(PATH)
    expect(writeFile).toHaveBeenCalledTimes(1)
    resolveFirst({ success: true })
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(writeFile).toHaveBeenCalledTimes(1)
    const after = usePreviewPaneStore.getState()
    expect(isDirty(after.drafts[PATH])).toBe(false)
    expect(after.saveStates[PATH]).toBe('saved')
  })

  it('保留我的修改 adopts the external disk text as the next expectContent gate', async () => {
    const writeFile = vi.fn().mockResolvedValue({ success: true })
    setWindowElectronAPI(writeFile)
    const mine = dirtyDraft('my edit\n')
    usePreviewPaneStore.getState().setDraft(PATH, keepDraftOverExternalDisk(mine, 'external disk\n'))

    await expect(savePreviewDraft(PATH)).resolves.toBe(true)
    expect(writeFile.mock.calls[0][0]).toMatchObject({
      filePath: PATH,
      content: 'my edit\n',
      expectContent: 'external disk\n',
    })
  })

  it('failure marks error, bumps reload, and leaves the draft dirty', async () => {
    const writeFile = vi.fn().mockResolvedValue({ success: false, error: 'externally modified' })
    setWindowElectronAPI(writeFile)
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('lost?\n'))

    await expect(savePreviewDraft(PATH)).resolves.toBe(false)
    const after = usePreviewPaneStore.getState()
    expect(after.saveStates[PATH]).toBe('error')
    expect(after.reloadTicks[PATH]).toBe(1)
    expect(isDirty(after.drafts[PATH])).toBe(true)
  })
})

describe('autosave singleton', () => {
  it('debounces a store draft edit into a real save', async () => {
    vi.useFakeTimers()
    const writeFile = vi.fn().mockResolvedValue({ success: true })
    setWindowElectronAPI(writeFile)
    ensurePreviewAutosaveScheduler()

    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('edited\n'))
    await vi.advanceTimersByTimeAsync(PREVIEW_AUTOSAVE_DELAY_MS - 1)
    expect(writeFile).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile.mock.calls[0][0]).toMatchObject({
      filePath: PATH,
      content: 'edited\n',
      expectContent: 'base\n',
    })

    const after = usePreviewPaneStore.getState()
    expect(isDirty(after.drafts[PATH])).toBe(false)
    expect(after.saveStates[PATH]).toBe('saved')
  })
})

describe('format on save（2027-01-02 刀三）', () => {
  it('formats TS content through codeIndexFormat before writing when enabled', async () => {
    const writeFile = vi.fn().mockResolvedValue({ success: true })
    const codeIndexFormat = vi.fn().mockResolvedValue({
      source: 'semantic',
      files: [{
        path: PATH,
        edits: [{ line: 1, col: 0, endLine: 1, endCol: 3, newText: 'const' }],
      }],
    })
    ;(globalThis as { window?: unknown }).window = { electronAPI: { writeFile, codeIndexFormat } }
    setEditorSettings({ formatOnSave: true, tabSize: 4, insertSpaces: false })
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('var x\n'))

    await expect(savePreviewDraft(PATH)).resolves.toBe(true)
    expect(codeIndexFormat).toHaveBeenCalledWith('/ws', PATH, 'var x\n', { tabSize: 4, insertSpaces: false })
    expect(writeFile).toHaveBeenCalledTimes(1)
    expect(writeFile.mock.calls[0][0]).toMatchObject({
      filePath: PATH,
      content: 'const x\n',
      expectContent: 'base\n',
    })
    const after = usePreviewPaneStore.getState()
    expect(after.drafts[PATH].content).toBe('const x\n')
    expect(after.drafts[PATH].baseline).toBe('const x\n')
    expect(isDirty(after.drafts[PATH])).toBe(false)
  })

  it('falls back to the original content when the formatter throws or declines', async () => {
    const writeFile = vi.fn().mockResolvedValue({ success: true })
    const codeIndexFormat = vi.fn().mockResolvedValue({ source: null, files: [] })
    ;(globalThis as { window?: unknown }).window = { electronAPI: { writeFile, codeIndexFormat } }
    setEditorSettings({ formatOnSave: true })
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('var x\n'))

    await expect(savePreviewDraft(PATH)).resolves.toBe(true)
    expect(writeFile.mock.calls[0][0].content).toBe('var x\n')

    const broken = vi.fn().mockRejectedValue(new Error('ipc down'))
    ;(globalThis as { window?: unknown }).window = { electronAPI: { writeFile, codeIndexFormat: broken } }
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('var y\n'))
    await expect(savePreviewDraft(PATH)).resolves.toBe(true)
    expect(writeFile.mock.calls[1][0].content).toBe('var y\n')
  })

  it('never calls the formatter when formatOnSave is off (default)', async () => {
    const writeFile = vi.fn().mockResolvedValue({ success: true })
    const codeIndexFormat = vi.fn()
    ;(globalThis as { window?: unknown }).window = { electronAPI: { writeFile, codeIndexFormat } }
    usePreviewPaneStore.getState().setDraft(PATH, dirtyDraft('var x\n'))

    await expect(savePreviewDraft(PATH)).resolves.toBe(true)
    expect(codeIndexFormat).not.toHaveBeenCalled()
    expect(writeFile.mock.calls[0][0].content).toBe('var x\n')
  })
})
