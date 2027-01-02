// ── 编辑器设置（2027-01-02 刀三）：纯解析 + 设置缓存 + 接线扫描 ──
// Pure resolver tests run for real; panel/CodeMirror/save-path behavior lives
// in jsdom/browser suites, so those files get explicit wiring scans.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_EDITOR_INSERT_SPACES,
  DEFAULT_EDITOR_TAB_SIZE,
  EDITOR_FONT_SIZE_MAX,
  EDITOR_FONT_SIZE_MIN,
  EDITOR_TAB_SIZE_MAX,
  EDITOR_TAB_SIZE_MIN,
  clampEditorFontSize,
  clampEditorTabSize,
  indentUnitFor,
  resolveEditorSettings,
} from '../src/shared/preview/editor-settings'
import {
  getEditorSettings,
  getEditorSettingsSnapshot,
  resetEditorSettingsCacheForTests,
  setEditorSettings,
  subscribeEditorSettings,
} from '../src/renderer/src/stores/editorSettingsStore'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

afterEach(() => {
  resetEditorSettingsCacheForTests()
})

describe('editor settings pure resolver', () => {
  it('falls back to complete defaults for absent/corrupt settings', () => {
    expect(resolveEditorSettings(undefined, 'typescript')).toEqual({
      tabSize: DEFAULT_EDITOR_TAB_SIZE,
      insertSpaces: DEFAULT_EDITOR_INSERT_SPACES,
      fontSize: DEFAULT_EDITOR_FONT_SIZE,
      wordWrap: false,
      formatOnSave: false,
    })
    expect(resolveEditorSettings({ tabSize: -5, fontSize: NaN, wordWrap: 'yes' as unknown as boolean }, null)).toEqual({
      tabSize: EDITOR_TAB_SIZE_MIN,
      insertSpaces: true,
      fontSize: DEFAULT_EDITOR_FONT_SIZE,
      wordWrap: false,
      formatOnSave: false,
    })
  })

  it('clamps tabSize to 1–8 and fontSize to 10–24 (rounded), ignoring non-finite values', () => {
    expect(clampEditorTabSize(0)).toBe(EDITOR_TAB_SIZE_MIN)
    expect(clampEditorTabSize(99)).toBe(EDITOR_TAB_SIZE_MAX)
    expect(clampEditorTabSize(3.6)).toBe(4)
    expect(clampEditorTabSize('4')).toBeUndefined()
    expect(clampEditorTabSize(Infinity)).toBeUndefined()
    expect(clampEditorFontSize(1)).toBe(EDITOR_FONT_SIZE_MIN)
    expect(clampEditorFontSize(99)).toBe(EDITOR_FONT_SIZE_MAX)
    expect(clampEditorFontSize(13.2)).toBe(13)
    expect(clampEditorFontSize(null)).toBeUndefined()
  })

  it('per-language overrides win for indentation only; global keeps fontSize/wordWrap/formatOnSave', () => {
    const resolved = resolveEditorSettings(
      {
        tabSize: 2,
        insertSpaces: true,
        fontSize: 15,
        wordWrap: true,
        formatOnSave: true,
        byLanguage: {
          python: { tabSize: 4, insertSpaces: false },
          go: { tabSize: 8 },
        },
      },
      'python',
    )
    expect(resolved).toEqual({
      tabSize: 4,
      insertSpaces: false,
      fontSize: 15,
      wordWrap: true,
      formatOnSave: true,
    })
    expect(resolveEditorSettings({ tabSize: 2, insertSpaces: true, byLanguage: { python: { tabSize: 4 } } }, 'go').tabSize).toBe(2)
    const go = resolveEditorSettings({ tabSize: 2, insertSpaces: true, byLanguage: { go: { tabSize: 8 } } }, 'go')
    expect(go.tabSize).toBe(8)
    expect(go.insertSpaces).toBe(true)
    expect(resolveEditorSettings({ byLanguage: { python: { tabSize: 4 } } }, null).tabSize).toBe(2)
  })

  it('indentUnitFor builds spaces from tabSize or a literal tab', () => {
    expect(indentUnitFor({ tabSize: 4, insertSpaces: true })).toBe('    ')
    expect(indentUnitFor({ tabSize: 2, insertSpaces: false })).toBe('\t')
    expect(indentUnitFor({ tabSize: 8, insertSpaces: true })).toBe('        ')
  })
})

describe('editorSettingsStore cache', () => {
  it('updates snapshot identity, notifies subscribers, and resets to the shared empty object', () => {
    let calls = 0
    const unsub = subscribeEditorSettings(() => {
      calls++
    })
    const before = getEditorSettingsSnapshot()
    expect(getEditorSettings()).toBeUndefined()
    const next = { tabSize: 4, wordWrap: true }
    setEditorSettings(next)
    expect(getEditorSettings()).toBe(next)
    expect(getEditorSettingsSnapshot()).toBe(next)
    expect(calls).toBe(1)
    // Setting the same reference is a no-op (allocation happens only on save).
    setEditorSettings(next)
    expect(calls).toBe(1)
    resetEditorSettingsCacheForTests()
    expect(getEditorSettings()).toBeUndefined()
    expect(getEditorSettingsSnapshot()).toEqual({})
    expect(getEditorSettingsSnapshot()).toBe(getEditorSettingsSnapshot())
    expect(before).toEqual({})
    expect(calls).toBe(2)
    unsub()
  })
})

describe('editor settings wiring (2027-01-02 刀三)', () => {
  const NAV_TYPES = read('src/renderer/src/navigation/types.ts')
  const SETTINGS_PAGE = read('src/renderer/src/components/settings/SettingsPage.tsx')
  const PANEL = read('src/renderer/src/components/settings/EditorSettingsPanel.tsx')
  const CM = read('src/renderer/src/components/preview/CodeMirrorEditor.tsx')
  const SAVE = read('src/renderer/src/components/preview/preview-save.ts')
  const ACTIONS = read('src/renderer/src/components/preview/text-edit-actions.ts')
  const APP_SETTINGS = read('src/renderer/src/hooks/useAppSettings.ts')
  const ZH = read('src/renderer/src/i18n/locales/zh.ts')
  const EN = read('src/renderer/src/i18n/locales/en.ts')
  const STORE = read('src/main/storage/settings-store.ts')

  it("navigation admits 'editor' and SettingsPage wires menu + section", () => {
    expect(NAV_TYPES).toMatch(/settingsTab\?[^\n]*'editor'/)
    expect(SETTINGS_PAGE).toContain("from './EditorSettingsPanel'")
    expect(SETTINGS_PAGE).toContain("key: 'editor'")
    expect(SETTINGS_PAGE).toContain("labelKey: 'appLayout.editor'")
    expect(SETTINGS_PAGE).toContain("case 'editor':")
    expect(SETTINGS_PAGE).toContain('<EditorSettingsPanel inline open onClose={() => {}} />')
  })

  it('the panel exposes every control through i18n (no hardcoded Chinese)', () => {
    for (const key of [
      'editorSettings.title',
      'editorSettings.tabSize',
      'editorSettings.insertSpaces',
      'editorSettings.fontSize',
      'editorSettings.wordWrap',
      'editorSettings.formatOnSave',
      'editorSettings.byLanguage',
    ]) {
      expect(PANEL).toContain(key)
    }
    expect(PANEL).not.toContain("'缩进宽度'")
    expect(PANEL).not.toContain("'自动换行'")
    expect(PANEL).not.toContain("'保存时格式化'")
    expect(PANEL).toContain('data-pm-editor-language-overrides')
    expect(PANEL).toContain('data-editor-lang={row.id}')
  })

  it('both locales carry appLayout.editor and all editorSettings keys', () => {
    for (const locale of [ZH, EN]) {
      expect(locale).toContain('editorSettings: {')
      for (const key of [
        'tabSize:',
        'tabSizeHelp:',
        'insertSpaces:',
        'insertSpacesHelp:',
        'fontSize:',
        'fontSizeHelp:',
        'wordWrap:',
        'wordWrapHelp:',
        'formatOnSave:',
        'formatOnSaveHelp:',
        'byLanguage:',
        'byLanguageHelp:',
        'inherit:',
        'spaces:',
        'tabs:',
      ]) {
        expect(locale).toContain(key)
      }
    }
    expect(ZH).toContain("editor: '编辑器'")
    expect(EN).toContain("editor: 'Editor'")
  })

  it('CodeMirrorEditor reconfigure compartments in place on settings change', () => {
    expect(CM).toContain('useEditorSettingsSnapshot')
    expect(CM).toContain('import { detectIndentation } from \'../../../../shared/preview/indent-detect\'')
    expect(CM).toContain('useState(() => detectIndentation(value))')
    expect(CM).toContain('resolveEditorSettings(useEditorSettingsSnapshot(), langId, detectedIndent)')
    expect(CM).toContain('setDetectedIndent(detectIndentation(value))')
    expect(CM).toContain('editorIndentComp.of(indentUnit.of(indentUnitFor(editorSettings)))')
    expect(CM).toContain('editorWrapComp.of(editorSettings.wordWrap ? EditorView.lineWrapping : [])')
    expect(CM).toContain('editorFontComp.of(editorFontTheme(editorSettings.fontSize))')
    expect(CM).toContain('editorIndentComp.reconfigure(indentUnit.of(indentUnitFor({ tabSize: editorTabSize, insertSpaces: editorInsertSpaces })))')
    expect(CM).toContain('editorWrapComp.reconfigure(editorWordWrap ? EditorView.lineWrapping : [])')
    expect(CM).toContain('editorFontComp.reconfigure(editorFontTheme(editorFontSize))')
    expect(CM).toContain('[editorTabSize, editorInsertSpaces, editorWordWrap, editorFontSize]')
  })

  it('preview save formats only when enabled and passes the resolved indent options', () => {
    expect(SAVE).toContain('formatOnSave === true')
    expect(SAVE).toContain('codeIndexFormat(workspaceDir, path, content, {')
    expect(SAVE).toContain('tabSize: resolved.tabSize')
    expect(SAVE).toContain('insertSpaces: resolved.insertSpaces')
    expect(SAVE).toContain('applyTextEditsToText(content, file.edits)')
  })

  it('format command resolves the same per-language options', () => {
    expect(ACTIONS).toContain('resolveEditorSettings(getEditorSettings(), resolveCodeLang(path))')
    expect(ACTIONS).toContain('codeIndexFormat(workspaceDir, path, text, { tabSize: resolved.tabSize, insertSpaces: resolved.insertSpaces })')
  })

  it('useAppSettings syncs the cache on load, broadcast, and every save path', () => {
    expect((APP_SETTINGS.match(/setEditorSettings\(/g) ?? []).length).toBeGreaterThanOrEqual(5)
    expect(APP_SETTINGS).toContain('setEditorSettings(next.editor)')
    expect(APP_SETTINGS).toContain('setEditorSettings(s.editor)')
    expect(APP_SETTINGS).toContain('setEditorSettings(updated.editor)')
    expect(APP_SETTINGS).toContain('setEditorSettings(fresh.editor)')
  })

  it('settings-store normalizes the editor group on read', () => {
    expect(STORE).toContain('editor: readGroup(parsed.editor, readEditorSettings)')
    expect(STORE).toContain('clampEditorTabSize')
    expect(STORE).toContain('clampEditorFontSize')
  })
})
