// ── Agent persona settings (灵魂/名字/人设) ──
// Edits the persona fields of settings.json via SettingsContext; supports
// drawer and inline (settings page section) mounting.
import React, { useState, useEffect } from 'react'
import { App as AntdApp, Drawer, Input, Button, Typography, Space } from 'antd'
import { SaveOutlined } from '@ant-design/icons'
import { useSettings } from '../../hooks/SettingsContext'
import { useTranslation } from '../../i18n/useTranslation'
import { notify } from '../../utils/notify'
import { SectionTitle } from './SectionTitle'
import { useSettingsDraft } from './useSettingsDraft'

const { TextArea } = Input
const { Text } = Typography

interface AgentSettingsProps {
  open: boolean
  onClose: () => void
  inline?: boolean
}

function AgentSettings({ open, onClose, inline }: AgentSettingsProps): React.ReactElement {
  const { settings, saving, saveSettings } = useSettings()
  const { t } = useTranslation()
  const { modal } = AntdApp.useApp()
  const [localSettings, setLocalSettings] = useState(settings)

  // 草稿族的脏保护（2026-12-12 Nielsen 审查 批次③）：原来切分区/关抽屉即静默
  // 丢弃称呼与人设的未保存编辑。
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
  const { isDirty, confirmLeave } = useSettingsDraft(localSettings, settings, confirmDiscard)

  useEffect(() => {
    if (open) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- modal-open reset: re-seeds the local draft from props when the dialog opens
      setLocalSettings(settings)
    }
  }, [open, settings])

  const handleSave = async () => {
    try {
      await saveSettings(localSettings)
      notify.success(t('agentDrawer.saved'))
    } catch {
      notify.error(t('agentDrawer.saveFailed'))
    }
  }

  const formContent = (
    <>
      <SectionTitle>{t('agentDrawer.title')}</SectionTitle>
      <Space orientation="vertical" size="large" style={{ width: '100%' }}>
      {/* My Name */}
      <div>
        <Text strong style={{ display: 'block', marginBottom: 4 }}>
          {t('agentDrawer.myName')}
        </Text>
        <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
          {t('agentDrawer.myNameHelp')}
        </Text>
        <Input
          style={{ width: '100%' }}
          placeholder={t('agentDrawer.myNamePlaceholder')}
          value={localSettings.myName}
          onChange={(e) => setLocalSettings(prev => ({ ...prev, myName: e.target.value }))}
        />
      </div>

      {/* Your Name */}
      <div>
        <Text strong style={{ display: 'block', marginBottom: 4 }}>
          {t('agentDrawer.yourName')}
        </Text>
        <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
          {t('agentDrawer.yourNameHelp')}
        </Text>
        <Input
          style={{ width: '100%' }}
          placeholder={t('agentDrawer.yourNamePlaceholder')}
          value={localSettings.yourName}
          onChange={(e) => setLocalSettings(prev => ({ ...prev, yourName: e.target.value }))}
        />
      </div>

      {/* Soul */}
      <div>
        <Text strong style={{ display: 'block', marginBottom: 4 }}>
          {t('agentDrawer.soul')}
        </Text>
        <Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
          {t('agentDrawer.soulHelp')}
        </Text>
        <TextArea
          style={{ width: '100%' }}
          rows={6}
          placeholder={t('agentDrawer.soulPlaceholder')}
          value={localSettings.soul}
          onChange={(e) => setLocalSettings(prev => ({ ...prev, soul: e.target.value }))}
        />
      </div>

      {/* Save Button + 未保存提示（脏保护） */}
      <Text type="secondary" style={{ display: 'block', fontSize: 12, visibility: isDirty ? 'visible' : 'hidden' }}>
        {t('common.unsavedHint')}
      </Text>
      <Button
        type="primary"
        block
        icon={<SaveOutlined />}
        loading={saving}
        disabled={!isDirty}
        onClick={handleSave}
      >
        {t('agentDrawer.save')}
      </Button>
    </Space>
    </>
  )

  if (inline) {
    return <div style={{ height: '100%', overflow: 'auto' }}>{formContent}</div>
  }

  return (
    <>
      <Drawer title={t('agentDrawer.title')} open={open} onClose={() => { void confirmLeave().then((leave) => { if (leave) onClose() }) }} size={400}>
        {formContent}
      </Drawer>
    </>
  )
}

export default AgentSettings
