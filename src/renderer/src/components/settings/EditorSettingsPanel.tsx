// ── Editor settings section（2027-01-02 刀三）──
// 代码编辑器手感设置：缩进宽度/空格或 Tab、编辑区字号、自动换行、保存时
// 格式化、按语言缩进覆盖。与高级设置同款：live settings，改一下即整存。
import React, { useState } from 'react'
import { Drawer, InputNumber, Select, Space, Switch, Typography } from 'antd'
import { useSettings } from '../../hooks/SettingsContext'
import { useTranslation } from '../../i18n/useTranslation'
import { notifyFailure } from '../../utils/notify'
import type { EditorLanguageSettings, EditorSettings } from '../../types/settings'
import {
  DEFAULT_EDITOR_FONT_SIZE,
  DEFAULT_EDITOR_TAB_SIZE,
  EDITOR_FONT_SIZE_MAX,
  EDITOR_FONT_SIZE_MIN,
  EDITOR_TAB_SIZE_MAX,
  EDITOR_TAB_SIZE_MIN,
} from '../../../../shared/preview/editor-settings'
import { SectionTitle } from './SectionTitle'
import { SETTINGS_CONTROL_SHORT } from './form-controls'

const { Text } = Typography

/** 设置面板里常见的可覆盖缩进语言（与 shared/preview/code-lang 的 id 对齐）。 */
const EDITOR_LANGUAGE_ROWS: { id: string; label: string }[] = [
  { id: 'typescript', label: 'TypeScript' },
  { id: 'tsx', label: 'TSX' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'jsx', label: 'JSX' },
  { id: 'python', label: 'Python' },
  { id: 'go', label: 'Go' },
  { id: 'rust', label: 'Rust' },
  { id: 'java', label: 'Java' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'json', label: 'JSON' },
  { id: 'markup', label: 'HTML / XML' },
  { id: 'css', label: 'CSS' },
  { id: 'markdown', label: 'Markdown' },
]

interface EditorSettingsPanelProps {
  open: boolean
  onClose: () => void
  inline?: boolean
}

function EditorSettingsPanel({ open, onClose, inline }: EditorSettingsPanelProps): React.ReactElement {
  const { t } = useTranslation()
  const { settings, loading, saving, saveSettings } = useSettings()
  const [busy, setBusy] = useState(false)
  const disabled = loading || saving || busy
  const editor = settings.editor ?? {}

  const save = async (patch: Partial<EditorSettings>): Promise<void> => {
    if (disabled) return
    setBusy(true)
    try {
      // undefined 字段在 JSON 序列化时自动缺席（清空覆盖即回缺省）。
      await saveSettings({ ...settings, editor: { ...editor, ...patch } })
    } catch (err) {
      notifyFailure('editorSettings.save', err, t('notify.saveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const patchLanguage = (lang: string, patch: { tabSize?: number | undefined; insertSpaces?: boolean | undefined }): void => {
    const next: Record<string, EditorLanguageSettings> = { ...(editor.byLanguage ?? {}) }
    const entry: EditorLanguageSettings = { ...(next[lang] ?? {}) }
    if ('tabSize' in patch) {
      if (typeof patch.tabSize === 'number' && Number.isFinite(patch.tabSize)) entry.tabSize = patch.tabSize
      else delete entry.tabSize
    }
    if ('insertSpaces' in patch) {
      if (typeof patch.insertSpaces === 'boolean') entry.insertSpaces = patch.insertSpaces
      else delete entry.insertSpaces
    }
    if (Object.keys(entry).length === 0) delete next[lang]
    else next[lang] = entry
    void save({ byLanguage: Object.keys(next).length > 0 ? next : undefined })
  }

  const toggle = (
    labelKey: string,
    helpKey: string,
    checked: boolean,
    onChange: (value: boolean) => void,
  ): React.ReactElement => (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, marginBottom: 16 }}>
      <div>
        <Text strong style={{ display: 'block', fontSize: 13 }}>
          {t(labelKey)}
        </Text>
        <Text type="secondary" style={{ fontSize: 12, display: 'block' }}>
          {t(helpKey)}
        </Text>
      </div>
      <Switch aria-label={t(labelKey)} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  )

  const tabSize = editor.tabSize ?? DEFAULT_EDITOR_TAB_SIZE
  const insertSpaces = editor.insertSpaces !== false
  const fontSize = editor.fontSize ?? DEFAULT_EDITOR_FONT_SIZE
  const wordWrap = editor.wordWrap === true
  const formatOnSave = editor.formatOnSave === true

  const body = (
    <>
      <SectionTitle>{t('editorSettings.title')}</SectionTitle>
      <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 16 }}>
        {t('editorSettings.intro')}
      </Text>
      <Space orientation="vertical" size={0} style={{ width: '100%' }}>
        <div style={{ marginBottom: 16 }}>
          <Text strong style={{ display: 'block', fontSize: 13 }}>
            {t('editorSettings.tabSize')}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
            {t('editorSettings.tabSizeHelp')}
          </Text>
          <InputNumber
            aria-label={t('editorSettings.tabSize')}
            style={SETTINGS_CONTROL_SHORT}
            min={EDITOR_TAB_SIZE_MIN}
            max={EDITOR_TAB_SIZE_MAX}
            precision={0}
            value={tabSize}
            disabled={disabled}
            onChange={(value) => {
              void save({ tabSize: typeof value === 'number' ? value : undefined })
            }}
          />
        </div>
        {toggle('editorSettings.insertSpaces', 'editorSettings.insertSpacesHelp', insertSpaces, (value) => {
          void save({ insertSpaces: value })
        })}
        <div style={{ marginBottom: 16 }}>
          <Text strong style={{ display: 'block', fontSize: 13 }}>
            {t('editorSettings.fontSize')}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 8 }}>
            {t('editorSettings.fontSizeHelp')}
          </Text>
          <InputNumber
            aria-label={t('editorSettings.fontSize')}
            style={SETTINGS_CONTROL_SHORT}
            min={EDITOR_FONT_SIZE_MIN}
            max={EDITOR_FONT_SIZE_MAX}
            precision={0}
            value={fontSize}
            disabled={disabled}
            onChange={(value) => {
              void save({ fontSize: typeof value === 'number' ? value : undefined })
            }}
          />
        </div>
        {toggle('editorSettings.wordWrap', 'editorSettings.wordWrapHelp', wordWrap, (value) => {
          void save({ wordWrap: value })
        })}
        {toggle('editorSettings.formatOnSave', 'editorSettings.formatOnSaveHelp', formatOnSave, (value) => {
          void save({ formatOnSave: value })
        })}
        <div style={{ marginBottom: 8 }}>
          <Text strong style={{ display: 'block', fontSize: 13 }}>
            {t('editorSettings.byLanguage')}
          </Text>
          <Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: 10 }}>
            {t('editorSettings.byLanguageHelp')}
          </Text>
          <div data-pm-editor-language-overrides style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {EDITOR_LANGUAGE_ROWS.map((row) => {
              const entry = editor.byLanguage?.[row.id]
              const spaceMode = entry?.insertSpaces === undefined ? 'inherit' : entry.insertSpaces ? 'spaces' : 'tabs'
              return (
                <div
                  key={row.id}
                  data-editor-lang={row.id}
                  style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 30 }}
                >
                  <span style={{ width: 120, fontSize: 12, color: 'var(--pm-text)' }}>{row.label}</span>
                  <InputNumber
                    aria-label={`${row.label} ${t('editorSettings.tabSize')}`}
                    style={{ width: 110 }}
                    min={EDITOR_TAB_SIZE_MIN}
                    max={EDITOR_TAB_SIZE_MAX}
                    precision={0}
                    placeholder={t('editorSettings.inherit', { value: String(tabSize) })}
                    value={typeof entry?.tabSize === 'number' ? entry.tabSize : null}
                    disabled={disabled}
                    onChange={(value) => {
                      patchLanguage(row.id, { tabSize: typeof value === 'number' ? value : undefined })
                    }}
                  />
                  <Select
                    aria-label={`${row.label} ${t('editorSettings.insertSpaces')}`}
                    style={{ width: 140 }}
                    disabled={disabled}
                    value={spaceMode}
                    options={[
                      { value: 'inherit', label: t('editorSettings.inherit', { value: insertSpaces ? t('editorSettings.spaces') : t('editorSettings.tabs') }) },
                      { value: 'spaces', label: t('editorSettings.spaces') },
                      { value: 'tabs', label: t('editorSettings.tabs') },
                    ]}
                    onChange={(value: string) => {
                      patchLanguage(row.id, {
                        insertSpaces: value === 'inherit' ? undefined : value === 'spaces',
                      })
                    }}
                  />
                </div>
              )
            })}
          </div>
        </div>
      </Space>
    </>
  )

  if (inline) return body
  return (
    <Drawer title={t('editorSettings.title')} open={open} onClose={onClose} size={520}>
      {body}
    </Drawer>
  )
}

export default EditorSettingsPanel
