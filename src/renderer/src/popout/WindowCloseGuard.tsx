// ── Secondary-window unsaved-draft close guard (P0-4) ──
// Reports the window's dirty draft count to main (the main process intercepts
// window close while non-zero), then answers the close request with a three-way
// dialog: save all & close / discard & close / cancel. Force-close rides a
// dedicated IPC so the main guard is bypassed only on an explicit decision.

import React, { useEffect, useState } from 'react'
import { Button, Modal } from 'antd'
import { usePreviewPaneStore } from '../stores/previewPaneStore'
import { isDirty } from '../stores/preview-edit'
import { saveAllPreviewDrafts } from '../components/preview/PreviewPane'
import { useTranslation } from '../i18n/useTranslation'

function dirtyCountOf(): number {
  const drafts = usePreviewPaneStore.getState().drafts
  return Object.values(drafts).filter((entry) => isDirty(entry)).length
}

export function WindowCloseGuard(): React.ReactElement | null {
  const { t } = useTranslation()
  const dirtyCount = usePreviewPaneStore((s) => Object.values(s.drafts).filter((entry) => isDirty(entry)).length)
  const [prompt, setPrompt] = useState<{ count: number } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    window.electronAPI.secondarySetDirty?.(dirtyCount)
  }, [dirtyCount])

  useEffect(() => {
    const unsub = window.electronAPI.onSecondaryCloseRequest?.((event) => {
      const current = dirtyCountOf()
      if (current <= 0) {
        window.electronAPI.secondaryForceClose?.()
        return
      }
      setPrompt({ count: event?.count || current })
    })
    return () => unsub?.()
  }, [])

  if (!prompt) return null

  const cancel = (): void => {
    if (saving) return
    setPrompt(null)
  }

  const discard = (): void => {
    setPrompt(null)
    window.electronAPI.secondaryForceClose?.()
  }

  const saveAndClose = async (): Promise<void> => {
    if (saving) return
    setSaving(true)
    const ok = await saveAllPreviewDrafts(undefined, true)
    setSaving(false)
    if (ok) {
      setPrompt(null)
      window.electronAPI.secondaryForceClose?.()
    } else {
      // A failed save (conflict / refusal) keeps the window and the dialog
      // open with the remaining dirty count instead of silently discarding.
      setPrompt({ count: dirtyCountOf() || prompt.count })
    }
  }

  return (
    <Modal
      open
      title={t('previewPane.closeWindowTitle')}
      closable={false}
      maskClosable={false}
      keyboard={false}
      onCancel={cancel}
      footer={[
        <Button key="cancel" onClick={cancel} disabled={saving}>
          {t('previewPane.closeCancel')}
        </Button>,
        <Button key="discard" danger onClick={discard} disabled={saving}>
          {t('previewPane.closeWindowDiscard')}
        </Button>,
        <Button key="save" type="primary" loading={saving} onClick={() => void saveAndClose()}>
          {t('previewPane.closeWindowSave')}
        </Button>,
      ]}
    >
      <div data-pm-close-guard>{t('previewPane.closeWindowBody', { count: Math.max(dirtyCount, prompt.count) })}</div>
    </Modal>
  )
}
