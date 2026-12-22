/**
 * Immersive project window IDE upgrade — P0 acceptance pins.
 *
 * P0-1 immersive default edit mode (workbench stays view)
 * P0-2 CodeMirror features + language coverage + per-file state cache
 * P0-3 multi-file save-all / status bar / reopen closed tab
 * P0-4 dirty close guard (main + renderer) + preview tab persistence
 * P0-5 window-level shortcut layer + Quick Open fuzzy palette
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { immersiveShortcutFromInput } from '../src/shared/immersive-shortcuts'
import { filterQuickOpen, fuzzyScore, relativePathOf } from '../src/shared/preview/quick-open'
import { effectivePreviewMode } from '../src/renderer/src/stores/preview-edit'
import { usePreviewPaneStore, DRAFT_CONVERSATION_KEY } from '../src/renderer/src/stores/previewPaneStore'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')

describe('P0-1 immersive default edit mode', () => {
  it('effectivePreviewMode: immersive text → source; explicit choice wins; workbench stays view', () => {
    expect(effectivePreviewMode(undefined, 'text', true)).toBe('source')
    expect(effectivePreviewMode(undefined, 'text', false)).toBe('view')
    expect(effectivePreviewMode(undefined, 'markdown', true)).toBe('view')
    expect(effectivePreviewMode(undefined, 'html', true)).toBe('view')
    expect(effectivePreviewMode('view', 'text', true)).toBe('view')
    expect(effectivePreviewMode('source', 'text', false)).toBe('source')
    expect(effectivePreviewMode(undefined, null, true)).toBe('view')
  })

  it('immersive flag is set by WorkspacePane only when immersive; workbench never enables it', () => {
    const pane = src('src/renderer/src/components/workbench/WorkspacePane.tsx')
    expect(pane).toContain('store.setImmersiveDefaultEdit(!!immersive)')
    expect(pane).toContain('usePreviewPaneStore.getState().setImmersiveDefaultEdit(false)')
    const actions = src('src/renderer/src/components/workbench/preview-file-actions.tsx')
    expect(actions).toContain('effectivePreviewMode(previewModes[activePath], activeKind, immersiveDefaultEdit)')
    const content = src('src/renderer/src/components/preview/PreviewContent.tsx')
    expect(content).toContain('effectivePreviewMode(explicitMode, kind, immersiveDefaultEdit)')
  })
})

describe('P0-2 CodeMirror feature set + language map + per-file state cache', () => {
  const cm = src('src/renderer/src/components/preview/CodeMirrorEditor.tsx')

  it('completion, brackets, folding, comment toggle, rectangular/crosshair, size-gated selection matches', () => {
    for (const token of ['closeBrackets()', 'keymap.of(closeBracketsKeymap)', 'foldGutter({ markerDOM: foldMarkerDOM })', 'codeFolding()', 'keymap.of(foldKeymap)', 'indentOnInput()', 'toggleComment', 'rectangularSelection()', 'crosshairCursor()']) {
      expect(cm).toContain(token)
    }
    expect(cm).toContain("key: 'Mod-/'")
    expect(cm).toContain('SELECTION_MATCH_LIMIT')
    expect(cm).toContain('initialValueRef.current.length <= SELECTION_MATCH_LIMIT ? [highlightSelectionMatches()] : []')
  })

  it('per-file EditorState cache remembers state + scroll and bounds the map', () => {
    expect(cm).toContain('EDITOR_STATE_CACHE_LIMIT = 12')
    expect(cm).toContain('rememberEditorState(pathRef.current, view.state, view.scrollDOM.scrollTop)')
    expect(cm).toContain('cached.state.doc.toString() === initialValueRef.current')
    expect(cm).toContain('view.scrollDOM.scrollTop = reusable.scrollTop')
  })

  it('expanded language mapping includes the P0 targets', () => {
    const lang = src('src/renderer/src/components/preview/codemirror-lang.ts')
    const table = src('src/shared/preview/code-lang.ts')
    for (const ext of ['kt', 'kts', 'swift', 'cs', 'lua', 'dart', 'scss', 'sass', 'scala', 'ps1']) {
      expect(table).toMatch(new RegExp(`(?:^|\\n)\\s*${ext}:`))
    }
    expect(lang).toContain('clike')
    expect(lang).toContain('swift')
    expect(lang).toContain('lua')
    expect(lang).toContain('sass')
    expect(lang).toContain('powerShell')
  })
})

describe('P0-3 multi-file operations + reopen + status bar', () => {
  beforeEach(() => {
    usePreviewPaneStore.setState({
      tabsByConversation: {},
      activeByConversation: {},
      closedTabsByConversation: {},
      drafts: {},
      saveStates: {},
      previewModes: {},
    })
  })

  it('closeTab stacks the closed tab; reopenClosedTab restores it as active', () => {
    const s = usePreviewPaneStore.getState()
    s.openFile('conv', '/ws/a.ts')
    s.openFile('conv', '/ws/b.ts')
    s.closeTab('conv', '/ws/b.ts')
    expect(usePreviewPaneStore.getState().activeByConversation.conv).toBe('/ws/a.ts')
    expect((usePreviewPaneStore.getState().tabsByConversation.conv ?? []).map((t) => t.path)).toEqual(['/ws/a.ts'])
    usePreviewPaneStore.getState().reopenClosedTab('conv')
    expect((usePreviewPaneStore.getState().tabsByConversation.conv ?? []).map((t) => t.path)).toEqual(['/ws/a.ts', '/ws/b.ts'])
    expect(usePreviewPaneStore.getState().activeByConversation.conv).toBe('/ws/b.ts')
    expect(usePreviewPaneStore.getState().closedTabsByConversation.conv).toBeUndefined()
  })

  it('saveStates set/clear and dirty-count helpers back the status bar + close guard', () => {
    const s = usePreviewPaneStore.getState()
    s.openFile('conv', '/ws/a.ts')
    s.setSaveState('/ws/a.ts', 'saving')
    expect(usePreviewPaneStore.getState().saveStates['/ws/a.ts']).toBe('saving')
    usePreviewPaneStore.getState().setSaveState('/ws/a.ts', null)
    expect(usePreviewPaneStore.getState().saveStates['/ws/a.ts']).toBeUndefined()
    expect(DRAFT_CONVERSATION_KEY).toBe('__draft__')
  })

  it('PreviewPane exports shared save helpers and renders the status bar', () => {
    const pane = src('src/renderer/src/components/preview/PreviewPane.tsx')
    expect(pane).toContain('export function dirtyDraftPaths')
    expect(pane).toContain('export async function savePreviewDraft')
    expect(pane).toContain('export async function saveAllPreviewDrafts')
    expect(pane).toContain("'pulsemind-preview-save-all'")
    expect(pane).toContain('<EditorStatusBar conversationId={conversationId} />')
    const bar = src('src/renderer/src/components/preview/EditorStatusBar.tsx')
    for (const key of ['statusPosition', 'statusLines', 'statusEditing', 'statusViewing', 'statusDirty', 'statusSaving', 'statusSaveError']) {
      expect(bar).toContain(key)
    }
    expect(bar).toContain('data-pm-editor-statusbar')
    expect(bar).toContain("eol === '\\r\\n' ? 'CRLF' : 'LF'")
    expect(bar).toContain("bom ? ' · BOM' : ''")
  })
})

describe('P0-4 dirty close guard + tab persistence', () => {
  it('main intercepts close only while dirty, sends close-request, and force-close destroys', () => {
    const win = src('src/main/popout-window.ts')
    expect(win).toContain('const dirtySecondaryWindows = new Map<number, number>()')
    expect(win).toContain("win.on('close', (event) => {")
    expect(win).toContain('event.preventDefault()')
    expect(win).toContain('IPC_CHANNELS.SECONDARY_CLOSE_REQUEST')
    expect(win).toContain("win.webContents.on('render-process-gone'")
    expect(win).toContain('export function setSecondaryDirtyCount')
    expect(win).toContain('export function forceCloseSecondaryWindow')
    expect(win).toContain('win.destroy()')
    // closeAllPopouts keeps destroying directly (quitting main is never trapped)
    const closeAll = win.slice(win.indexOf('export function closeAllPopouts'), win.indexOf('export function closeAllPopouts') + 400)
    expect(closeAll).toContain('win.destroy()')
    const handler = src('src/main/ipc/popout.handler.ts')
    expect(handler).toContain('IPC_CHANNELS.SECONDARY_SET_DIRTY')
    expect(handler).toContain('setSecondaryDirtyCount(event.sender, count)')
    expect(handler).toContain('IPC_CHANNELS.SECONDARY_FORCE_CLOSE')
    expect(handler).toContain('forceCloseSecondaryWindow(event.sender)')
  })

  it('IPC channel + preload + bridge expose the four secondary methods; renderer guards all three choices', () => {
    const channels = src('src/shared/ipc-channels.ts')
    for (const name of ['SECONDARY_SET_DIRTY', 'SECONDARY_CLOSE_REQUEST', 'SECONDARY_FORCE_CLOSE', 'SECONDARY_SHORTCUT']) {
      expect(channels).toContain(name)
    }
    const preload = src('src/preload/index.ts')
    for (const api of ['secondarySetDirty', 'secondaryForceClose', 'onSecondaryCloseRequest', 'onSecondaryShortcut']) {
      expect(preload).toContain(api)
    }
    const bridge = src('src/shared/types/electron-bridge.ts')
    for (const api of ['secondarySetDirty', 'secondaryForceClose', 'onSecondaryCloseRequest', 'onSecondaryShortcut']) {
      expect(bridge).toContain(api)
    }
    const guard = src('src/renderer/src/popout/WindowCloseGuard.tsx')
    expect(guard).toContain('window.electronAPI.secondarySetDirty?.(dirtyCount)')
    expect(guard).toContain('window.electronAPI.onSecondaryCloseRequest?.')
    expect(guard).toContain('saveAllPreviewDrafts(undefined, true)')
    expect(guard).toContain('window.electronAPI.secondaryForceClose?.()')
    for (const key of ['closeWindowTitle', 'closeWindowBody', 'closeWindowSave', 'closeWindowDiscard', 'closeCancel']) {
      expect(guard).toContain(key)
    }
  })

  it('preview pane state persists tabs + active per conversation only (drafts stay in memory)', () => {
    const store = src('src/renderer/src/stores/previewPaneStore.ts')
    expect(store).toContain("name: 'pulsemind-preview-pane'")
    expect(store).toContain('tabsByConversation: s.tabsByConversation,')
    expect(store).toContain('activeByConversation: s.activeByConversation,')
    const partialize = store.slice(store.indexOf('partialize: (s) =>'), store.indexOf('as PreviewPaneState'))
    expect(partialize).not.toContain('drafts')
    expect(partialize).not.toContain('previewModes')
    const guard = src('src/renderer/src/popout/WindowCloseGuard.tsx')
    expect(guard).toContain('Object.values(s.drafts).filter((entry) => isDirty(entry)).length')
  })
})

describe('P0-5 shortcuts + Quick Open', () => {
  it('immersiveShortcutFromInput maps the platform-mod chords and tab cycling', () => {
    const mac = (key: string, mods: Record<string, boolean> = {}) =>
      immersiveShortcutFromInput({ key, meta: true, ...mods }, true)
    expect(mac('s')).toBe('save')
    expect(mac('s', { shift: true })).toBe('saveAll')
    expect(mac('p')).toBe('quickOpen')
    expect(mac('f', { shift: true })).toBe('workspaceSearch')
    expect(mac('b')).toBe('toggleTree')
    expect(mac('w')).toBe('closeTab')
    expect(mac('t', { shift: true })).toBe('reopenClosedTab')
    expect(mac('ArrowRight', { alt: true })).toBe('nextTab')
    expect(mac('ArrowLeft', { alt: true })).toBe('prevTab')
    expect(immersiveShortcutFromInput({ key: 'Tab', control: true }, true)).toBe('nextTab')
    expect(immersiveShortcutFromInput({ key: 'Tab', control: true, shift: true }, true)).toBe('prevTab')
    // Windows/Linux use control as the modifier, never meta.
    expect(immersiveShortcutFromInput({ key: 's', control: true }, false)).toBe('save')
    expect(immersiveShortcutFromInput({ key: 'w', control: true }, false)).toBe('closeTab')
    expect(immersiveShortcutFromInput({ key: 's' }, false)).toBeNull()
    expect(immersiveShortcutFromInput({ key: 's', meta: true }, false)).toBeNull()
    expect(mac('x')).toBeNull()
    expect(mac('p', { alt: true })).toBeNull()
  })

  it('main attaches shortcuts ONLY to project windows and prevents default before forwarding', () => {
    const shortcut = src('src/main/secondary-shortcuts.ts')
    expect(shortcut).toContain("before-input-event")
    expect(shortcut).toContain("input.type !== 'keyDown'")
    expect(shortcut).toContain('immersiveShortcutFromInput(')
    expect(shortcut).toContain('event.preventDefault()')
    expect(shortcut).toContain('IPC_CHANNELS.SECONDARY_SHORTCUT')
    const win = src('src/main/popout-window.ts')
    const projectWin = win.slice(win.indexOf('export async function openProjectWindow'))
    expect(projectWin).toContain('attachImmersiveShortcuts(win)')
    const popoutWin = win.slice(win.indexOf('export async function openPopoutWindow'), win.indexOf('export async function openProjectWindow'))
    expect(popoutWin).not.toContain('attachImmersiveShortcuts')
  })

  it('renderer shortcut hook wires every action and confirms dirty tab close', () => {
    const hook = src('src/renderer/src/popout/useImmersiveShortcuts.ts')
    for (const action of ["case 'save':", "case 'saveAll':", "case 'quickOpen':", "case 'workspaceSearch':", "case 'toggleTree':", "case 'closeTab':", "case 'reopenClosedTab':", "case 'nextTab':", "case 'prevTab':"]) {
      expect(hook).toContain(action)
    }
    expect(hook).toContain('window.electronAPI.onSecondaryShortcut')
    expect(hook).toContain('Modal.confirm(')
    expect(hook).toContain('previewPane.closeDirtyTitle')
    expect(hook).toContain('previewPane.closeDiscard')
    expect(hook).toContain('useSecondaryLayoutStore.getState().focusSearch()')
    expect(hook).toContain('useSecondaryLayoutStore.getState().toggleTree()')
    expect(hook).toContain('store.reopenClosedTab(conv)')
    const pop = src('src/renderer/src/popout/PopoutApp.tsx')
    expect(pop).toContain('useImmersiveShortcuts({ enabled: isProjectWindow, conversationId: activeConvKey, onQuickOpen: openQuickOpen })')
    expect(pop).toContain('<WindowCloseGuard />')
    expect(pop).toContain('<QuickOpenModal')
    expect(pop).toContain('open={isProjectWindow && quickOpen}')
  })

  it('Quick Open fuzzy filter ranks basename substring over directory/subsequence and is deterministic', () => {
    expect(relativePathOf('/ws/src/app.ts', '/ws')).toBe('src/app.ts')
    expect(relativePathOf('/ws/src/app.ts', '/ws/')).toBe('src/app.ts')
    expect(relativePathOf('/other/app.ts', '/ws')).toBe('/other/app.ts')
    expect(relativePathOf('/ws', '/ws')).toBe('')

    const files = ['/ws/src/app.ts', '/ws/app/index.ts', '/ws/src/my-app.ts', '/ws/docs/readme.md', '/ws/src/alpha.ts']
    const ts = filterQuickOpen(files, 'app', '/ws')
    expect(ts.map((e) => e.relative)).toContain('src/app.ts')
    expect(ts[0].relative).toBe('src/app.ts')
    expect(filterQuickOpen(files, 'readme', '/ws').map((e) => e.relative)).toEqual(['docs/readme.md'])
    expect(filterQuickOpen(files, 'zzzz', '/ws')).toEqual([])
    expect(filterQuickOpen(files, '', '/ws').length).toBe(5)
    expect(filterQuickOpen(files, '', '/ws', 2).length).toBe(2)
    // deterministic ordering on ties
    const a = filterQuickOpen(files, 's', '/ws').map((e) => e.relative)
    const b = filterQuickOpen(files, 's', '/ws').map((e) => e.relative)
    expect(a).toEqual(b)
    expect(fuzzyScore('src', 'src/app.ts')).not.toBeNull()
    expect(fuzzyScore('sz', 'src/app.ts')).toBeNull()
    // substring beats a scattered subsequence
    expect(fuzzyScore('app', 'app.ts')!).toBeGreaterThan(fuzzyScore('app', 'a_p_p.ts')!)
  })

  it('QuickOpenModal loads via findFiles, filters fuzzy, opens preview file, supports keyboard', () => {
    const modal = src('src/renderer/src/popout/QuickOpenModal.tsx')
    expect(modal).toContain('window.electronAPI')
    expect(modal).toContain("findFiles({ dir: workspaceDir, type: 'f', maxDepth: 10, maxResults: QUICK_OPEN_FIND_MAX })")
    expect(modal).toContain('filterQuickOpen(files, query, workspaceDir, QUICK_OPEN_LIMIT)')
    expect(modal).toContain('usePreviewPaneStore.getState().openFile(conversationId ?? null, path)')
    for (const token of ["event.key === 'ArrowDown'", "event.key === 'ArrowUp'", "event.key === 'Enter'", "event.key === 'Escape'"]) {
      expect(modal).toContain(token)
    }
    expect(modal).toContain('data-pm-quick-open')
    expect(modal).toContain('data-quick-open-item')
    expect(modal).toContain('previewPane.quickOpenNoWorkspace')
  })

  it('workspace search shortcut switches to the search card and focuses its input', () => {
    const store = src('src/renderer/src/stores/secondaryLayoutStore.ts')
    expect(store).toContain('searchFocusTick: number')
    expect(store).toContain('focusSearch: () => void')
    expect(store).toContain('searchFocusTick: s.searchFocusTick + 1')
    expect(store).toContain('treeCollapsed: false,')
    // partialize stays geometry-only
    expect(store).toContain('partialize: (s) => ({ explorerWidth: s.explorerWidth })')
    const search = src('src/renderer/src/components/workbench/SearchPanel.tsx')
    expect(search).toContain('useSecondaryLayoutStore((s) => s.searchFocusTick)')
    expect(search).toContain('inputRef.current?.focus()')
    expect(search).toContain('ref={inputRef}')
  })
})
