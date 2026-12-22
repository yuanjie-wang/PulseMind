// ── Memory settings section（v2，PLAN-memory-wiki M7 / E5，2026-10-25）──
// 三个分区，用户面前只有一个名词「记忆」：手动记忆（MEMORY.md 编辑）、
// 自动记忆（总开关卡片内含提取频率与「立即提取」）、已提取的记忆（浏览/搜索/删除，
// 经验归技能中心）。2026-11-12 用户裁定恢复「清空」按钮：只清自动提取的三类
// （preference/decision/fact，含退役与被取代的历史行），经验与手写 MEMORY.md 不动。
import React, { useState, useEffect, useCallback } from 'react'
import { App as AntdApp, Drawer, Typography, Button, Input, InputNumber, Space, Popconfirm } from 'antd'
import { BookOutlined, ThunderboltOutlined, DeleteOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { CLOCK_TICK_MS, describeRelativeTimeText } from '../../utils/relative-time'
import { useSettings } from '../../hooks/SettingsContext'
import type { AppSettings } from '../../types/settings'
import { MemoryManager } from '../../memory/MemoryManager'
import FeatureSwitch, { SettingCard } from './FeatureSwitch'
import MemoryPagesBrowser from '../knowledge/MemoryPagesPanel'
import { SectionTitle } from './SectionTitle'
import { useSettingsDraft } from './useSettingsDraft'
import { SETTINGS_CONTROL_SHORT } from './form-controls'

const { Text } = Typography

interface MemorySettingsProps {
  open: boolean
  onClose: () => void
  memoryManager: MemoryManager
  inline?: boolean
}

function MemorySettings({ open, onClose, memoryManager, inline }: MemorySettingsProps): React.ReactElement {
  const [mdContent, setMdContent] = useState('')
  // MEMORY.md 的磁盘基线（脏判定的权威值）：loadMd 时与草稿同写，保存成功后
  // 草稿转正。2026-12-12 Nielsen 审查 P1：原来没有脏保护——关面板/切分区即
  // 丢掉未保存的手写记忆。
  const [mdBaseline, setMdBaseline] = useState('')
  const { modal } = AntdApp.useApp()
  const [sweeping, setSweeping] = useState(false)
  const [clearing, setClearing] = useState(false)
  // 清空后重挂载浏览件：面板的 load 只依赖 fixedType/typeFilter/submitted，
  // 宿主手里没有别的刷新把手，换 key 是最省事也最不会漏的一条。
  const [pagesKey, setPagesKey] = useState(0)
  // 上次自动记忆提取时刻：不读 useSettings 的启动快照——定时清扫由主进程随时
  // 落笔，快照必旧；面板打开时和手动提取后各自 getSettings 取新鲜值。
  const [lastSweepAt, setLastSweepAt] = useState<string | undefined>(undefined)
  const [now, setNow] = useState(() => Date.now())
  const { t } = useTranslation()
  const { settings, saveSettings } = useSettings()
  const memoryOn = settings.memoryEnabled ?? true
  const intervalHours = settings.memoryExtractIntervalHours ?? 6
  const lastSweepText = describeRelativeTimeText(lastSweepAt, now, t)

  const loadMd = useCallback(async () => {
    try {
      const text = await memoryManager.getMemoryMd()
      setMdContent(text)
      setMdBaseline(text)
    } catch (err) {
      notifyFailure('memory.loadMd', err, t('memoryDrawer.loadFailed'))
    }
  }, [memoryManager, t])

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
  const { isDirty, confirmLeave } = useSettingsDraft(mdContent, mdBaseline, confirmDiscard)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async data load, no cascading renders
    if (open) loadMd()
  }, [open, loadMd])

  // 相对文案的时钟（sidebar/welcome 同款 60s 粒度）——面板开着不动，文案也要走。
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  const loadLastSweep = useCallback(async () => {
    try {
      const fresh = await window.electronAPI.getSettings()
      setLastSweepAt(fresh.memoryLastSweepAt)
    } catch { /* 读不出就不显示——辅助信息不值得报错弹窗 */ }
  }, [])

  useEffect(() => {
    if (open) void loadLastSweep()
  }, [open, loadLastSweep])

  const handleSaveMd = async () => {
    // 保存失败必须可见（2026-12-12 Nielsen 审查 P1）：原来无 try/catch，失败
    // 是 unhandled rejection，用户以为存上了。
    try {
      await memoryManager.saveMemoryMd(mdContent)
    } catch (err) {
      notifyFailure('memory.saveMd', err, t('notify.saveFailed'))
      return
    }
    // 草稿转正：基线跟上，脏态归零。
    setMdBaseline(mdContent)
    notify.success(t('memoryDrawer.manualMemoriesSaved'))
  }

  /** 即时开关/数值：写盘失败要看得见（2026-12-12 Nielsen 审查 P2）——原来
   *  直接调 saveSettings 不接 catch，开关视觉回弹、零提示。 */
  const saveLive = (patch: Partial<AppSettings>): void => {
    void saveSettings({ ...settings, ...patch }).catch((err) => {
      notifyFailure('memory.liveSave', err, t('notify.saveFailed'))
    })
  }

  const handleSweepNow = async () => {
    setSweeping(true)
    try {
      const res = await window.electronAPI.runMemorySweepNow()
      if (res.error) notify.error(res.error)
      else notify.success(t('memoryDrawer.sweepDone', { count: res.extracted }))
      // 主进程刚落笔了新的 memoryLastSweepAt——取新鲜值刷新展示行
      await loadLastSweep()
    } catch (err) {
      notifyFailure('memory.sweep', err, t('memoryDrawer.sweepFailed'))
    } finally {
      setSweeping(false)
    }
  }

  // 清空提取记忆（2026-11-12 用户裁定「记忆设置面板中，需要提供清空按钮」）：
  // 只清记忆三型——经验归技能中心、手写 MEMORY.md 都不动。连退役/被取代的历史行
  // 一并删除：面板把灰卡也画出来，只清活页会留一屏灰卡，看着像没清干净。
  const handleClearAll = async () => {
    setClearing(true)
    try {
      const removed = await window.electronAPI.clearMemoryPages(['preference', 'decision', 'fact'])
      notify.success(t('memoryPages.cleared', { count: removed }))
      setPagesKey((k) => k + 1)
    } catch (err) {
      notifyFailure('memory.clearAll', err, t('memoryPages.clearFailed'))
    } finally {
      setClearing(false)
    }
  }

  const body = (
    <>
      <SectionTitle>{t('memoryDrawer.title')}</SectionTitle>

      {/* ── 手动记忆（MEMORY.md）── */}
      <SettingCard
        title={t('memoryDrawer.manualMemories')}
        help={t('memoryDrawer.manualMemoriesHelp')}
        extra={<Button type="primary" size="small" disabled={!isDirty} onClick={handleSaveMd}>{t('memoryDrawer.save')}</Button>}
      >
        <Input.TextArea
          value={mdContent}
          onChange={(e) => setMdContent(e.target.value)}
          rows={6}
          style={{ width: '100%', fontFamily: 'monospace', fontSize: 12 }}
        />
        <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 4, visibility: isDirty ? 'visible' : 'hidden' }}>
          {t('common.unsavedHint')}
        </Text>
      </SettingCard>

      {/* ── 自动记忆：总开关 + 提取频率（PLAN-memory-wiki M2c：主时机 = 定时清扫）── */}
      <FeatureSwitch
        label={t('memoryDrawer.masterSwitch')}
        help={t('memoryDrawer.masterSwitchHelp')}
        checked={memoryOn}
        onChange={(checked) => saveLive({ memoryEnabled: checked })}
      >
        <Space wrap align="center" size={[8, 8]}>
          <Text style={{ fontSize: 13 }}>{t('memoryDrawer.extractInterval')}</Text>
          <InputNumber
            min={0}
            max={168}
            step={1}
            value={intervalHours}
            onChange={(v) => saveLive({ memoryExtractIntervalHours: typeof v === 'number' ? v : 0 })}
            style={SETTINGS_CONTROL_SHORT}
            addonAfter={t('memoryDrawer.hoursUnit')}
          />
          <Button icon={<ThunderboltOutlined />} loading={sweeping} onClick={handleSweepNow}>
            {t('memoryDrawer.sweepNow')}
          </Button>
        </Space>
        <Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: 12 }}>
          {t('memoryDrawer.extractIntervalHelp')}
        </Text>
        {/* 上次提取时刻（settings.memoryLastSweepAt，主进程 sweep 落笔）：相对文案
            与 sidebar/welcome 同一套 describeRelativeTimeText；早退不算跑，无记录
            =「尚未提取」。 */}
        <Text type="secondary" style={{ display: 'block', marginTop: 2, fontSize: 12 }}>
          {lastSweepText ? t('memoryDrawer.lastSweep', { time: lastSweepText }) : t('memoryDrawer.lastSweepNever')}
        </Text>
      </FeatureSwitch>

      {/* ── 已提取的记忆（E5：内容归位设置面板；经验归技能中心不在过滤内）── */}
      <SettingCard
        title={t('memoryPages.browseTitle')}
        help={t('memoryPages.browseHelp')}
        extra={
          <Popconfirm
            title={t('memoryPages.clearConfirm')}
            okText={t('common.delete')}
            cancelText={t('common.cancel')}
            okButtonProps={{ danger: true }}
            onConfirm={handleClearAll}
          >
            <Button danger size="small" icon={<DeleteOutlined />} loading={clearing}>
              {t('memoryPages.clearAll')}
            </Button>
          </Popconfirm>
        }
      >
        <MemoryPagesBrowser key={pagesKey} deletable />
      </SettingCard>
    </>
  )

  if (inline) {
    return <div style={{ height: '100%', overflow: 'auto' }}>{body}</div>
  }

  return (
    <Drawer
      title={
        <span>
          <BookOutlined style={{ marginRight: 8 }} />
          {t('memoryDrawer.title')}
        </span>
      }
      open={open}
      onClose={() => { void confirmLeave().then((leave) => { if (leave) onClose() }) }}
      size={500}
    >
      {body}
    </Drawer>
  )
}

export default MemorySettings
