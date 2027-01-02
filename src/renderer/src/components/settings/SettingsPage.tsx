// ── Settings page ──
// PLAN-0.4.0: the settings modal promoted to a standard view (rendered by
// ViewHost). The five sections keep their drawer-era contract (inline/open/
// onClose) — `inline` renders the bare body, which is what a page wants.

import React from 'react'
import {
  BookOutlined,
  DesktopOutlined,
  SettingOutlined,
  DatabaseOutlined,
  UserOutlined,
  InfoCircleOutlined,
  ApiOutlined,
  KeyOutlined,
  AudioOutlined,
  CodeOutlined,
} from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { useNavigationStore } from '../../stores/navigationStore'
import { PAGE_COLUMN_MAX_WIDTH } from '../layout/CenteredPage'
import type { AppView } from '../../navigation/types'
import type { MemoryManager } from '../../memory/MemoryManager'
import AgentSettings from './AgentSettings'
import EnvironmentSettings from './EnvironmentSettings'
import DataRuntimeSettings from './DataRuntimeSettings'
import ExtensionSettings from './ExtensionSettings'
import EditorSettingsPanel from './EditorSettingsPanel'
import ShortcutsSettings from './ShortcutsSettings'
import LlmSettings from './LlmSettings'
import MemorySettings from './MemorySettings'
import VoiceSettings from './VoiceSettings'
import AboutPage from './AboutPage'
import { runSettingsLeaveGuard } from './settings-leave-guard'
import { PRESS_ROW_CLASS } from '../common/press'

type SettingsTab = NonNullable<AppView['settingsTab']>

const MENU: { key: SettingsTab; icon: React.ReactElement; labelKey: string }[] = [
  { key: 'environment', icon: <DesktopOutlined />, labelKey: 'appLayout.environment' },
  { key: 'settings', icon: <SettingOutlined />, labelKey: 'appLayout.settings' },
  { key: 'extension', icon: <ApiOutlined />, labelKey: 'appLayout.extension' },
  { key: 'editor', icon: <CodeOutlined />, labelKey: 'appLayout.editor' },
  { key: 'shortcuts', icon: <KeyOutlined />, labelKey: 'appLayout.shortcuts' },
  { key: 'assistant', icon: <UserOutlined />, labelKey: 'appLayout.assistant' },
  { key: 'memory', icon: <BookOutlined />, labelKey: 'appLayout.memory' },
  { key: 'data', icon: <DatabaseOutlined />, labelKey: 'appLayout.dataRuntime' },
  { key: 'voice', icon: <AudioOutlined />, labelKey: 'appLayout.voice' },
  { key: 'about', icon: <InfoCircleOutlined />, labelKey: 'menu.about' },
]

interface SettingsPageProps {
  memoryManager?: MemoryManager
  /** 常规's 数据清理 save prunes expired conversations main-side; the caller
   *  refreshes the list so ghosts never linger. */
  onReloadConversations?: () => void
  conversationCount?: number
  onEnforceConversationLimit?: (limit: number) => Promise<string[]>
}

function SettingsPage({ memoryManager, onReloadConversations, conversationCount, onEnforceConversationLimit }: SettingsPageProps): React.ReactElement {
  const { t } = useTranslation()
  const view = useNavigationStore((s) => s.view)
  const navigate = useNavigationStore((s) => s.navigate)
  // The section IS the view param: jump entries (search → 记忆) and the remembered
  // last view (navigateKind) land on the same tab, and local switches update the
  // store so the two never disagree. Absent param = default section.
  const paramTab = view.kind === 'settings' ? view.settingsTab : undefined
  const tab: SettingsTab = paramTab ?? 'environment'
  // A section holding unsaved edits (e.g. LlmSettings) registers a leave
  // guard; switching away runs it first and stops on a discarded navigation.
  const selectTab = (next: SettingsTab): void => {
    // Same-section click must not reach the guard: the section never unmounts,
    // so a confirmed "discard" would lie — the dialog claims the draft is gone
    // while it (and its dirty banner) survive in place.
    if (next === tab) return
    void runSettingsLeaveGuard().then((leave) => {
      if (leave) navigate({ kind: 'settings', settingsTab: next })
    })
  }

  const renderSection = (): React.ReactNode => {
    // onClose is drawer-era: inline sections never render the close affordance.
    switch (tab) {
      case 'data':
        return <DataRuntimeSettings inline open onClose={() => {}} />
      case 'memory':
        return memoryManager ? <MemorySettings inline open onClose={() => {}} memoryManager={memoryManager} /> : null
      case 'assistant':
        return <AgentSettings inline open onClose={() => {}} />
      case 'settings':
        return <LlmSettings inline open onClose={() => {}} />
      case 'extension':
        return <ExtensionSettings inline open onClose={() => {}} />
      case 'editor':
        return <EditorSettingsPanel inline open onClose={() => {}} />
      case 'shortcuts':
        return <ShortcutsSettings inline open onClose={() => {}} />
      case 'environment':
        return (
          <EnvironmentSettings
            inline
            open
            onClose={() => {}}
            onReloadConversations={onReloadConversations}
            conversationCount={conversationCount}
            onEnforceConversationLimit={onEnforceConversationLimit}
          />
        )
      case 'voice':
        return <VoiceSettings inline open onClose={() => {}} />
      case 'about':
        return <AboutPage />
      default:
        return null
    }
  }

  return (
    // Same centered treatment as 用量统计: the menu + body block is
    // capped and centered instead of stretching to the window edges, so wide
    // windows grow margins. The panes keep their independent scrolling, which
    // is why this page composes around PAGE_COLUMN_MAX_WIDTH rather than
    // reusing the CenteredPage shell.
    <div style={{ display: 'flex', justifyContent: 'center', height: '100%', overflow: 'hidden', background: 'var(--pm-bg)' }}>
      <div style={{ width: '100%', maxWidth: 160 + PAGE_COLUMN_MAX_WIDTH, minWidth: 0, display: 'flex' }}>
        {/* Left menu */}
        <div
          style={{
            width: 160,
            flexShrink: 0,
            borderRight: '1px solid var(--pm-border-hairline)',
            display: 'flex',
            flexDirection: 'column',
            padding: '16px 8px',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, overflow: 'auto' }}>
            {MENU.map((item) => (
              <div
                key={item.key}
                data-settings-menu={item.key}
                // Keyboard-reachable + press feedback (2026-12-05 hand-feel pass 2):
                // the mouse side keeps its JS hover guards, the class adds the
                // darken press and the :focus-visible ring for Tab walkers.
                className={PRESS_ROW_CLASS}
                tabIndex={0}
                role="button"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    selectTab(item.key)
                  }
                }}
                onClick={() => selectTab(item.key)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '9px 12px',
                  borderRadius: 6,
                  cursor: 'pointer',
                  fontSize: 13,
                  color: 'var(--pm-text-strong)',
                  // filter/opacity carried so pm-press-row's darken stays eased —
                  // an inline transition overrides the class's own (press.ts).
                  transition: 'background 0.15s, filter 0.09s ease, opacity 0.09s ease',
                  background: tab === item.key ? 'var(--pm-border-hairline)' : 'transparent',
                }}
                onMouseEnter={(e) => {
                  if (tab !== item.key) e.currentTarget.style.background = 'var(--pm-fill)'
                }}
                onMouseLeave={(e) => {
                  if (tab !== item.key) e.currentTarget.style.background = 'transparent'
                }}
              >
                <span style={{ fontSize: 15, flexShrink: 0 }}>{item.icon}</span>
                <span>{t(item.labelKey)}</span>
              </div>
            ))}
          </div>
        </div>

        {/* Section body — width-capped so forms and card grids stay readable on wide windows */}
        <div style={{ flex: 1, overflow: 'auto' }} className="settings-scroll">
          <div style={{ padding: '8px 24px 24px', maxWidth: PAGE_COLUMN_MAX_WIDTH }}>{renderSection()}</div>
        </div>
      </div>
    </div>
  )
}

export default SettingsPage
