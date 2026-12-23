// ── Project-window shortcut layer (P0-5) ──
// Main intercepts the window-level chords in before-input-event and forwards
// them as SECONDARY_SHORTCUT actions (DOM keydown never fires for those, and
// the native menu role is suppressed). This hook turns the action into the
// project window's editor command: save / save all / quick open / workspace
// search / toggle tree / close tab with dirty confirm / reopen / cycle tabs.

import { useEffect, useRef } from 'react'
import { Modal } from 'antd'
import type { ImmersiveShortcutAction } from '../../../shared/immersive-shortcuts'
import { isDirty } from '../stores/preview-edit'
import { DRAFT_CONVERSATION_KEY, usePreviewPaneStore } from '../stores/previewPaneStore'
import { useSecondaryLayoutStore } from '../stores/secondaryLayoutStore'
import { saveAllPreviewDrafts, savePreviewDraft } from '../components/preview/PreviewPane'
import { useTranslation } from '../i18n/useTranslation'

interface Options {
  enabled: boolean
  conversationId?: string
  onQuickOpen: () => void
}

export function useImmersiveShortcuts({ enabled, conversationId, onQuickOpen }: Options): void {
  const { t } = useTranslation()
  const convRef = useRef(conversationId)
  const quickOpenRef = useRef(onQuickOpen)
  // eslint-disable-next-line react-hooks/refs -- latest mirror for the mount-scoped IPC subscription
  convRef.current = conversationId
  // eslint-disable-next-line react-hooks/refs -- latest mirror for the mount-scoped IPC subscription
  quickOpenRef.current = onQuickOpen

  useEffect(() => {
    if (!enabled) return
    const run = (action: ImmersiveShortcutAction): void => {
      const store = usePreviewPaneStore.getState()
      const conv = convRef.current ?? null
      const key = conv ?? DRAFT_CONVERSATION_KEY
      const activePath = store.activeByConversation[key] ?? null
      const closeActive = (path: string): void => store.closeTab(conv, path)
      const requestCloseActive = (): void => {
        if (!activePath) return
        const entry = store.drafts[activePath]
        if (entry && isDirty(entry)) {
          Modal.confirm({
            title: t('previewPane.closeDirtyTitle'),
            content: t('previewPane.closeDirtyBody'),
            okText: t('previewPane.closeDiscard'),
            okButtonProps: { danger: true },
            cancelText: t('previewPane.closeCancel'),
            onOk: () => closeActive(activePath),
          })
          return
        }
        closeActive(activePath)
      }
      const cycleTab = (dir: 1 | -1): void => {
        const tabs = store.tabsByConversation[key] ?? []
        if (tabs.length < 2) return
        const idx = tabs.findIndex((tab) => tab.path === activePath)
        const next = tabs[(idx + dir + tabs.length) % tabs.length]
        if (next) store.setActive(conv, next.path)
      }

      switch (action) {
        case 'save':
          if (activePath) void savePreviewDraft(activePath, conv)
          return
        case 'saveAll':
          void saveAllPreviewDrafts(conv, false)
          return
        case 'quickOpen':
          quickOpenRef.current()
          return
        case 'workspaceSearch':
          useSecondaryLayoutStore.getState().focusSearch()
          return
        case 'toggleTree':
          useSecondaryLayoutStore.getState().toggleTree()
          return
        case 'closeTab':
          requestCloseActive()
          return
        case 'reopenClosedTab':
          store.reopenClosedTab(conv)
          return
        case 'nextTab':
          cycleTab(1)
          return
        case 'prevTab':
          cycleTab(-1)
          return
      }
    }
    return window.electronAPI.onSecondaryShortcut(({ action }) => run(action))
  }, [enabled, t])
}
