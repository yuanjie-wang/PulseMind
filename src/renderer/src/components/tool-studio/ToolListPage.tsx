// ── Tool list page (M5R browse/run state) ──
// Left ToolList + right ToolRunner (or the empty-state CTA when no tool is
// selected). Owns the tools state + ops; selection lives in the navigation
// params so it survives detours to other centers (navigateKind memory).

import React, { useCallback, useEffect, useState } from 'react'
import { App as AntdApp, Button, Input, Modal, theme } from 'antd'
import { PlusOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { useNavigationStore } from '../../stores/navigationStore'
import { studioConversationId } from '../../tool-studio/tool-prompt'
import { notify } from '../../utils/notify'
import type { UserTool } from '../../../../shared/types/user-tool'
import { ToolList } from './ToolList'
import { ToolRunner } from './ToolRunner'
import { LoadErrorState } from '../common/LoadErrorState'

export function ToolListPage({ selectedId }: { selectedId: string | null }): React.ReactElement {
  const { t } = useTranslation()
  const { modal } = AntdApp.useApp()
  const { token } = theme.useToken()
  const navigate = useNavigationStore((s) => s.navigate)
  const [tools, setTools] = useState<UserTool[]>([])
  /** 列表加载失败（2026-12-22）：此前 catch 只 console.warn，页面随后按「没有
   *  工具」渲染空态。现在失败占满内容区并给出重试。 */
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null)
  const [deletedPresets, setDeletedPresets] = useState<string[]>([])
  // Create flow: the tool is named first, so it exists before the workspace
  // opens (no unnamed record, no name guessed from the prompt).
  const [nameModalOpen, setNameModalOpen] = useState(false)
  const [newName, setNewName] = useState('')
  const [creating, setCreating] = useState(false)

  const load = useCallback((): Promise<void> => {
    return Promise.all([
      window.electronAPI.toolList(),
      window.electronAPI.toolGetDeletedPresets(),
    ])
      .then(([list, deleted]) => {
        setTools(list)
        setDeletedPresets(deleted)
        setLoadError(null)
      })
      .catch((err) => {
        console.warn('[ToolListPage] load failed:', err)
        setLoadError({ error: err })
      })
  }, [])

  useEffect(() => { void load() }, [load])

  const openTool = useCallback((id: string) => navigate({ kind: 'tools', toolId: id }), [navigate])
  const editTool = useCallback((tool: UserTool) => navigate({ kind: 'tools', toolId: tool.id, toolEditing: true }), [navigate])

  // A rename in the run view's header updates the manifest; mirror it into the
  // list so the row and the runner's iframe title agree without a reload.
  const handleRenamed = useCallback((updated: UserTool) => {
    setTools((prev) => prev.map((t) => (t.id === updated.id ? updated : t)))
  }, [])

  const openCreateModal = useCallback(() => {
    setNewName('')
    setNameModalOpen(true)
  }, [])

  const confirmCreate = useCallback(async () => {
    const name = newName.trim()
    if (!name) {
      notify.warning(t('toolStudio.nameRequired'))
      return
    }
    setCreating(true)
    try {
      const tool = await window.electronAPI.toolCreate({ name })
      setNameModalOpen(false)
      await load()
      navigate({ kind: 'tools', toolId: tool.id, toolEditing: true })
    } catch (err) {
      notify.error(t('toolStudio.createFailed', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setCreating(false)
    }
  }, [newName, notify, load, navigate, t])

  const duplicateTool = useCallback(async (tool: UserTool) => {
    try {
      const copy = await window.electronAPI.toolDuplicate(tool.id)
      await load()
      if (copy) {
        notify.success(t('toolStudio.duplicated', { name: copy.name }))
        openTool(copy.id)
      }
    } catch (err) {
      notify.error(t('toolStudio.duplicateFailed', { message: err instanceof Error ? err.message : String(err) }))
    }
  }, [notify, openTool, load, t])

  const removeTool = useCallback((tool: UserTool) => {
    modal.confirm({
      title: t('toolStudio.deleteTitle', { name: tool.name }),
      content: tool.preset
        ? t('toolStudio.deletePresetContent')
        : t('toolStudio.deleteContent'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        // 删除失败给 toast（full_20261011 M3-P2-3/X5）：无 try/catch 时失败
        // 只是 console 里一行 unhandled rejection，界面无反应。
        try {
          await window.electronAPI.toolDelete(tool.id)
        } catch (err) {
          notify.error(t('toolStudio.deleteFailed', { message: err instanceof Error ? err.message : String(err) }))
          return
        }
        // Drop the tool's build session with it — the conversation row is gone,
        // so a live engine would only keep writing into nothing.
        void window.electronAPI
          .agentSessionEngineCall(studioConversationId(tool.id), 'dispose', [])
          .catch(() => { /* no session was ever opened */ })
        if (tool.id === selectedId) navigate({ kind: 'tools' })
        await load()
      },
    })
  }, [modal, navigate, load, selectedId, t])

  const restorePresets = useCallback(async () => {
    try {
      const restored = await window.electronAPI.toolRestorePresets()
      await load()
      notify.success(restored.length > 0 ? t('toolStudio.restored', { count: restored.length }) : t('toolStudio.restoreNothing'))
    } catch (err) {
      notify.error(t('toolStudio.restoreFailed', { message: err instanceof Error ? err.message : String(err) }))
    }
  }, [notify, load, t])

  const selected = tools.find((t) => t.id === selectedId) ?? null

  if (loadError) {
    return (
      <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', background: token.colorBgContainer }}>
        <LoadErrorState error={loadError.error} onRetry={() => void load()} />
      </div>
    )
  }

  return (
    <div style={{ height: '100%', display: 'flex', overflow: 'hidden', background: token.colorBgContainer }}>
      <ToolList
        tools={tools}
        selectedId={selectedId}
        hasDeletedPresets={deletedPresets.length > 0}
        onOpen={openTool}
        onCreate={openCreateModal}
        onRestorePresets={() => void restorePresets()}
      />
      <div style={{ flex: 1, minWidth: 0, overflow: 'hidden' }}>
        {selected ? (
          <ToolRunner
            key={selected.id}
            tool={selected}
            onEdit={editTool}
            onDuplicate={(tool) => void duplicateTool(tool)}
            onDelete={removeTool}
            onRenamed={handleRenamed}
          />
        ) : (
          <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
            <div style={{ fontSize: 16, fontWeight: 600 }}>{t('toolStudio.heroTitle')}</div>
            <div style={{ fontSize: 13, color: token.colorTextTertiary, maxWidth: 380, textAlign: 'center', lineHeight: 1.8 }}>
              {t('toolStudio.heroBody')}
            </div>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreateModal}>{t('toolStudio.newTool')}</Button>
          </div>
        )}
      </div>

      <Modal
        title={t('toolStudio.newTool')}
        open={nameModalOpen}
        okText={t('toolStudio.createOk')}
        cancelText={t('common.cancel')}
        confirmLoading={creating}
        onOk={() => void confirmCreate()}
        onCancel={() => setNameModalOpen(false)}
        width={360}
      >
        <Input
          autoFocus
          value={newName}
          onChange={(e) => setNewName(e.target.value)}
          onPressEnter={() => void confirmCreate()}
          placeholder={t('toolStudio.namePlaceholder')}
          maxLength={40}
        />
      </Modal>
    </div>
  )
}
