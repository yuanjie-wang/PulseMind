// ── General settings section (常规，原「环境设置」) ──
// 设置 → 常规: language, appearance, the launch/data-cleanup preferences
// (moved here out of 数据与运行, 2026-09-21), the agent run limits (loop
// iterations / parallel sub-agents) and the default workspace directory.
// The read-only OS/time/directory rows lived here once and are gone — the
// workspace picker is the only path surface left. Drawer-capable but
// rendered inline in the settings page.
import React, { useState, useEffect } from 'react'
import { Alert, Drawer, Input, InputNumber, Button, Typography, Space, Select, Switch, Modal } from 'antd'
import { SaveOutlined, GlobalOutlined, BgColorsOutlined, ThunderboltOutlined, TeamOutlined, FolderOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { useSettings } from '../../hooks/SettingsContext'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import type { DataPaths } from '../../types/electron'
import type { AppSettings } from '../../types/settings'
import { DEFAULT_MAX_CONVERSATIONS, MAX_MAX_CONVERSATIONS, MIN_MAX_CONVERSATIONS, normalizeMaxConversations } from '../../../../shared/conversation-limits'
import { retentionOptions } from './retention-options'
import { SectionTitle } from './SectionTitle'
import { SETTINGS_CONTROL_LONG, SETTINGS_CONTROL_SHORT } from './form-controls'
import { useSettingsDraft } from './useSettingsDraft'

const { Text } = Typography

interface EnvironmentSettingsProps {
  open: boolean
  onClose: () => void
  inline?: boolean
  /** 数据清理's retention save prunes expired conversations main-side
   *  (SETTINGS_SET awaits cleanupExpiredConversations); the caller refreshes
   *  the conversation list so pruned sessions never linger as clickable
   *  ghosts that a later open resurrects (saveConversation is an UPSERT). */
  onReloadConversations?: () => void
  /** Current number of conversations; shown beside the limit, and lowering the
   *  limit below it warns that saving will immediately evict old ones. */
  conversationCount?: number
  /** Run the forced eviction immediately after a limit save that overflows. */
  onEnforceConversationLimit?: (limit: number) => Promise<string[]>
}

function EnvironmentSettings({ open, onClose, inline, onReloadConversations, conversationCount, onEnforceConversationLimit }: EnvironmentSettingsProps): React.ReactElement {
  const { settings, loading, saving, saveSettings } = useSettings()
  const { locale, setLocale, t } = useTranslation()
  const [modal, modalHolder] = Modal.useModal()
  const [dataPaths, setDataPaths] = useState<DataPaths | null>(null)
  const [localWorkspaceDir, setLocalWorkspaceDir] = useState(settings.workspaceDir || '')
  const [localMaxConversations, setLocalMaxConversations] = useState(settings.maxConversations ?? DEFAULT_MAX_CONVERSATIONS)
  const [localLoopLimit, setLocalLoopLimit] = useState(settings.maxLoopIterations ?? 200)
  const [localParallelLimit, setLocalParallelLimit] = useState(settings.maxParallelSubAgents ?? 5)
  const [localConcurrentLoops, setLocalConcurrentLoops] = useState(settings.maxConcurrentLoops ?? 2)
  const [busy, setBusy] = useState(false)
  const disabled = loading || saving || busy
  const currentConversationCount = typeof conversationCount === 'number' ? conversationCount : null
  const normalizedDraftMaxConversations = normalizeMaxConversations(localMaxConversations)
  const overflowConversationCount = currentConversationCount !== null
    ? Math.max(0, currentConversationCount - normalizedDraftMaxConversations)
    : 0

  // 草稿族的脏保护（2026-12-12 Nielsen 审查 批次③）：文本/数值字段走
  // 「草稿 + 保存钮」——脏时给提示、切分区/关抽屉先问；开关类仍是即时保存，
  // 两族各守各的规矩。
  const confirmDiscard = (): Promise<boolean> => new Promise((resolve) => {
    modal.confirm({
      title: t('common.discardTitle'),
      content: t('common.discardContent'),
      okText: t('common.discard'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    })
  })
  const { isDirty, confirmLeave } = useSettingsDraft(
    { workspaceDir: localWorkspaceDir, maxConversations: localMaxConversations, maxLoopIterations: localLoopLimit, maxParallelSubAgents: localParallelLimit, maxConcurrentLoops: localConcurrentLoops },
    { workspaceDir: settings.workspaceDir || '', maxConversations: settings.maxConversations ?? DEFAULT_MAX_CONVERSATIONS, maxLoopIterations: settings.maxLoopIterations ?? 200, maxParallelSubAgents: settings.maxParallelSubAgents ?? 5, maxConcurrentLoops: settings.maxConcurrentLoops ?? 2 },
    confirmDiscard,
  )

  // Sync the draft fields and load the data paths on open
  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- modal-open reset: re-seeds the draft fields from props; the async path load follows
      setLocalWorkspaceDir(settings.workspaceDir || '')
      setLocalMaxConversations(settings.maxConversations ?? DEFAULT_MAX_CONVERSATIONS)
      setLocalLoopLimit(settings.maxLoopIterations ?? 200)
      setLocalParallelLimit(settings.maxParallelSubAgents ?? 5)
      setLocalConcurrentLoops(settings.maxConcurrentLoops ?? 2)
      window.electronAPI
        .getDataPaths()
        .then(setDataPaths)
        .catch(() => {
          setDataPaths(null)
        })
    }
  }, [open, settings.workspaceDir, settings.maxConversations])

  // The launch/cleanup toggles are LIVE settings — each writes exactly its own
  // field over the current object (the contract 数据与运行's group had before
  // moving here), while the workspace dir and the run limits stay behind the
  // 保存 button at the bottom.
  const save = async (patch: Partial<AppSettings>): Promise<void> => {
    if (disabled) return
    setBusy(true)
    try {
      const days = patch.conversationRetentionDays
      if (days !== undefined && days > 0) {
        const confirmed = await modal.confirm({
          title: t('dataRuntime.retentionConfirmTitle'),
          content: t('dataRuntime.retentionConfirmContent', { n: days }),
          okText: t('common.confirm'),
          cancelText: t('common.cancel'),
          okButtonProps: { danger: true },
        })
        if (!confirmed) return
      }
      await saveSettings({ ...settings, ...patch })
      // The main-side handler already awaited the prune — refresh now, in the
      // success branch only (a failed save deleted nothing).
      onReloadConversations?.()
    } catch (err) {
      notifyFailure('environment.save', err, t('notify.saveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const handleSave = async () => {
    const normalizedMaxConversations = normalizeMaxConversations(localMaxConversations)
    const actualCount = currentConversationCount ?? 0
    const overflow = Math.max(0, actualCount - normalizedMaxConversations)
    if (overflow > 0) {
      const confirmed = await modal.confirm({
        title: t('dataRuntime.maxConversationsCleanupTitle'),
        content: t('dataRuntime.maxConversationsCleanupContent', { count: actualCount, limit: normalizedMaxConversations, excess: overflow }),
        okText: t('common.confirm'),
        cancelText: t('common.cancel'),
        okButtonProps: { danger: true },
      })
      if (!confirmed) return
    }
    setLocalMaxConversations(normalizedMaxConversations)
    try {
      await saveSettings({
        ...settings,
        workspaceDir: localWorkspaceDir,
        maxConversations: normalizedMaxConversations,
        maxLoopIterations: localLoopLimit,
        maxParallelSubAgents: localParallelLimit,
        maxConcurrentLoops: localConcurrentLoops,
      })
      if (overflow > 0) await onEnforceConversationLimit?.(normalizedMaxConversations)
      notify.success(t('environmentDrawer.saved'))
    } catch (err) {
      // 原始原因进附注（2026-12-22），不再只剩一句通用「保存失败」。
      notifyFailure('environment.save', err, t('environmentDrawer.saveFailed'))
    }
  }

  // 即时写入的开关/选择（语言、主题）：失败要看得见（2026-12-12 Nielsen 审查
  // P2）——原来直接调 saveSettings 不接 catch，写盘失败时控件视觉已翻、零提示。
  const saveLive = (patch: Partial<AppSettings>): void => {
    void saveSettings({ ...settings, ...patch }).catch((err) => {
      notifyFailure('environment.saveLive', err, t('notify.saveFailed'))
    })
  }

  const handleLocaleChange = (newLocale: 'zh' | 'en') => {
    setLocale(newLocale)
    saveLive({ locale: newLocale })
  }

  // PLAN-dark-mode M1: the theme preference saves immediately, like the
  // language above. App.tsx resolves 'system' against prefers-color-scheme and
  // flips html[data-theme]; main re-resolves it for the title-bar overlay on
  // the SETTINGS_SET this triggers.
  const handleThemeChange = (next: 'light' | 'dark' | 'system') => {
    saveLive({ theme: next })
  }

  const heading = (key: string) => (
    <Text strong style={{ display: 'block', fontSize: 14, marginBottom: 12 }}>{t(`dataRuntime.${key}`)}</Text>
  )
  const toggle = (key: string, checked: boolean, onChange: (checked: boolean) => void) => (
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16, marginBottom: 16 }}>
      <div>
        <Text strong style={{ display: 'block', fontSize: 13 }}>{t(`dataRuntime.${key}`)}</Text>
        <Text type="secondary" style={{ fontSize: 12 }}>{t(`dataRuntime.${key}Help`)}</Text>
      </div>
      <Switch aria-label={t(`dataRuntime.${key}`)} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  )
  const options = retentionOptions(t).map(({ days, label }) => ({ value: days, label }))

  const body = (
    <>
      <SectionTitle>
        {t('environmentDrawer.title')}
      </SectionTitle>
      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
        {/* Language Selector — top */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 8 }}>
            <GlobalOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.language')}
          </Text>
          <Select
            value={locale}
            onChange={handleLocaleChange}
            style={SETTINGS_CONTROL_SHORT}
            options={[
              { value: 'zh', label: '中文' },
              { value: 'en', label: 'English' },
            ]}
          />
        </div>

        {/* Appearance (PLAN-dark-mode M1) — three-way, saved immediately. */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 8 }}>
            <BgColorsOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.appearance')}
          </Text>
          <Select
            value={settings.theme ?? 'light'}
            onChange={handleThemeChange}
            style={SETTINGS_CONTROL_SHORT}
            options={[
              { value: 'light', label: t('environmentDrawer.appearanceLight') },
              { value: 'dark', label: t('environmentDrawer.appearanceDark') },
              { value: 'system', label: t('environmentDrawer.appearanceSystem') },
            ]}
          />
        </div>

        {/* 启动 / 数据清理 — moved here out of 数据与运行 (2026-09-21).
            Live writes through save() above; the retention confirm lives
            there too, because the main-side handler awaits the prune. */}
        <section>
          {heading('launch')}
          {toggle('launchAtLogin', settings.launchAtLogin ?? false, (value) => { void save({ launchAtLogin: value }) })}
          {/* 拼写检查（2026-12-18）：Chromium Hunspell 常驻 + 输入逐词检查，
              中文场景高频误报纯烧 CPU——缺省关，显式开才挂。保存即生效
              （main 侧 settings-side-effects 落 session）。 */}
          {toggle('spellcheck', settings.spellcheckEnabled === true, (value) => { void save({ spellcheckEnabled: value }) })}
        </section>
        <section>
          {heading('cleanup')}
          <Text strong style={{ display: 'block', fontSize: 13, marginBottom: 4 }}>{t('dataRuntime.maxConversations')}</Text>
          <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 4 }}>{t('dataRuntime.maxConversationsHelp')}</Text>
          {currentConversationCount !== null && (
            <Text type="secondary" style={{ display: 'block', fontSize: 12, marginBottom: 8 }}>
              {t('dataRuntime.maxConversationsCurrent', { count: currentConversationCount })}
            </Text>
          )}
          <InputNumber
            aria-label={t('dataRuntime.maxConversations')}
            min={MIN_MAX_CONVERSATIONS}
            max={MAX_MAX_CONVERSATIONS}
            step={100}
            disabled={disabled}
            value={localMaxConversations}
            onChange={(val) => setLocalMaxConversations(val ?? DEFAULT_MAX_CONVERSATIONS)}
            style={SETTINGS_CONTROL_SHORT}
          />
          {overflowConversationCount > 0 && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 8 }}
              title={t('dataRuntime.maxConversationsOverflow', {
                count: currentConversationCount ?? 0,
                limit: normalizedDraftMaxConversations,
                excess: overflowConversationCount,
              })}
            />
          )}
          <Text strong style={{ display: 'block', fontSize: 13, marginTop: 16, marginBottom: 8 }}>{t('dataRuntime.conversationRetention')}</Text>
          <Select aria-label={t('dataRuntime.conversationRetention')} style={SETTINGS_CONTROL_SHORT} disabled={disabled}
            value={settings.conversationRetentionDays ?? 0} options={options}
            onChange={(days: number) => { void save({ conversationRetentionDays: days }) }} />
          <Alert type="warning" showIcon style={{ marginTop: 8, marginBottom: 16 }} title={t('dataRuntime.conversationRetentionHelp')} />
          <Text strong style={{ display: 'block', fontSize: 13, marginBottom: 8 }}>{t('dataRuntime.runRetention')}</Text>
          <Select aria-label={t('dataRuntime.runRetention')} style={SETTINGS_CONTROL_SHORT} disabled={disabled}
            value={settings.routineRunRetentionDays ?? 0} options={options}
            onChange={(days: number) => { void save({ routineRunRetentionDays: days }) }} />
          <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 8 }}>{t('dataRuntime.runRetentionHelp')}</Text>
        </section>

        {/* Agent run limits — editable like the fields above. */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 4 }}>
            <ThunderboltOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.maxLoopIterations')}
          </Text>
          <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
            {t('environmentDrawer.maxLoopIterationsHelp')}
          </Text>
          <InputNumber
            min={1}
            max={500}
            step={10}
            value={localLoopLimit}
            onChange={(val) => setLocalLoopLimit(val ?? 200)}
            style={SETTINGS_CONTROL_SHORT}
          />
        </div>

        <div>
          <Text strong style={{ display: 'block', marginBottom: 4 }}>
            <TeamOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.maxParallelSubAgents')}
          </Text>
          <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
            {t('environmentDrawer.maxParallelSubAgentsHelp')}
          </Text>
          <InputNumber
            min={1}
            max={10}
            value={localParallelLimit}
            onChange={(val) => setLocalParallelLimit(val ?? 5)}
            style={SETTINGS_CONTROL_SHORT}
          />
        </div>

        <div>
          <Text strong style={{ display: 'block', marginBottom: 4 }}>
            <ThunderboltOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.maxConcurrentLoops')}
          </Text>
          <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
            {t('environmentDrawer.maxConcurrentLoopsHelp')}
          </Text>
          <InputNumber
            min={1}
            max={16}
            value={localConcurrentLoops}
            onChange={(val) => setLocalConcurrentLoops(val ?? 2)}
            style={SETTINGS_CONTROL_SHORT}
          />
        </div>

        {/* Default workspace — the one path surface left on this pane. */}
        <div>
          <Text strong style={{ display: 'block', marginBottom: 8 }}>
            <FolderOutlined style={{ marginRight: 6 }} />
            {t('environmentDrawer.workspace')}
          </Text>
          <Space.Compact style={SETTINGS_CONTROL_LONG}>
            <Input
              placeholder={dataPaths?.workspaceDir || t('environmentDrawer.workspacePlaceholder')}
              value={localWorkspaceDir}
              onChange={(e) => setLocalWorkspaceDir(e.target.value)}
            />
            <Button
              type="text"
              icon={<FolderOpenOutlined />}
              onClick={() => {
                const dir = localWorkspaceDir || dataPaths?.workspaceDir
                if (dir) {
                  window.electronAPI.openFolder(dir).catch((err: unknown) => {
                    notifyFailure('environment.openFolder', err, t('notify.openFailed'))
                  })
                }
              }}
            />
          </Space.Compact>
        </div>

        {/* Save Button + 未保存提示（脏保护） */}
        <Text type="secondary" style={{ display: 'block', fontSize: 12, visibility: isDirty ? 'visible' : 'hidden' }}>
          {t('common.unsavedHint')}
        </Text>
        <Button type="primary" block icon={<SaveOutlined />} loading={saving} disabled={!isDirty || disabled} onClick={handleSave}>
          {t('environmentDrawer.save')}
        </Button>
      </Space>
      {modalHolder}
    </>
  )

  if (inline) {
    return (
      <div style={{ height: '100%', overflow: 'auto' }}>
        {body}
      </div>
    )
  }

  return (
    <>
      <Drawer title={t('environmentDrawer.title')} open={open} onClose={() => { void confirmLeave().then((leave) => { if (leave) onClose() }) }} size={400}>
        {body}
      </Drawer>
    </>
  )
}

export default EnvironmentSettings
