// ── 代码编辑器设置解析（2027-01-02 刀三）──
//
// 纯模块（零依赖）：设置面板、主进程归一化与 CM 扩展共用同一套缺省与
// 钳制规则。设置字段可缺席（老 settings.json），Resolved 恒有完整值。

import type { EditorSettings } from '../types/settings'

export const EDITOR_TAB_SIZE_MIN = 1
export const EDITOR_TAB_SIZE_MAX = 8
export const EDITOR_FONT_SIZE_MIN = 10
export const EDITOR_FONT_SIZE_MAX = 24
export const DEFAULT_EDITOR_TAB_SIZE = 2
export const DEFAULT_EDITOR_INSERT_SPACES = true
export const DEFAULT_EDITOR_FONT_SIZE = 12
export const DEFAULT_EDITOR_WORD_WRAP = false
export const DEFAULT_EDITOR_FORMAT_ON_SAVE = false

export interface ResolvedEditorSettings {
  tabSize: number
  insertSpaces: boolean
  fontSize: number
  wordWrap: boolean
  formatOnSave: boolean
}

/** Indentation guessed from the file content (2027-01-02 刀五): fields stay
 *  optional so a tab-indented file only pins `insertSpaces: false` (tab display
 *  width keeps following settings). */
export interface DetectedIndentation {
  tabSize?: number
  insertSpaces?: boolean
}

export function clampEditorTabSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(EDITOR_TAB_SIZE_MAX, Math.max(EDITOR_TAB_SIZE_MIN, Math.round(value)))
}

export function clampEditorFontSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(EDITOR_FONT_SIZE_MAX, Math.max(EDITOR_FONT_SIZE_MIN, Math.round(value)))
}

/** 全局设置 + 按语言覆盖 + 文件自动识别 → 生效值。优先级：
 *  显式语言覆盖 > 内容识别（detected）> 全局设置 > 缺省。
 *  语言 id 精确匹配 byLanguage 的键。 */
export function resolveEditorSettings(
  settings: EditorSettings | null | undefined,
  langId: string | null | undefined,
  detected?: DetectedIndentation | null,
): ResolvedEditorSettings {
  const global = settings ?? {}
  const override = langId ? global.byLanguage?.[langId] : undefined
  const overrideTabSize = clampEditorTabSize(override?.tabSize)
  const detectedTabSize = clampEditorTabSize(detected?.tabSize)
  const globalTabSize = clampEditorTabSize(global.tabSize)
  const overrideSpaces = typeof override?.insertSpaces === 'boolean' ? override.insertSpaces : undefined
  const detectedSpaces = typeof detected?.insertSpaces === 'boolean' ? detected.insertSpaces : undefined
  const globalSpaces = typeof global.insertSpaces === 'boolean' ? global.insertSpaces : undefined
  return {
    tabSize: overrideTabSize ?? detectedTabSize ?? globalTabSize ?? DEFAULT_EDITOR_TAB_SIZE,
    insertSpaces: overrideSpaces ?? detectedSpaces ?? globalSpaces ?? DEFAULT_EDITOR_INSERT_SPACES,
    fontSize: clampEditorFontSize(global.fontSize) ?? DEFAULT_EDITOR_FONT_SIZE,
    wordWrap: typeof global.wordWrap === 'boolean' ? global.wordWrap : DEFAULT_EDITOR_WORD_WRAP,
    formatOnSave: typeof global.formatOnSave === 'boolean' ? global.formatOnSave : DEFAULT_EDITOR_FORMAT_ON_SAVE,
  }
}

/** CM indentUnit 字符串：空格缩进按 tabSize 个空格，Tab 缩进为 \t。 */
export function indentUnitFor(settings: Pick<ResolvedEditorSettings, 'tabSize' | 'insertSpaces'>): string {
  return settings.insertSpaces ? ' '.repeat(settings.tabSize) : '\t'
}
