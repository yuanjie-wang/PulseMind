// ── 预览动作菜单（2026-10-31 抽共享）──
// 工作台地址栏的 ⋯ 更多菜单与沉浸窗口页签条右端的 ⋯（2026-10-31 用户裁定
// 「沉浸模式去掉地址栏那一行」）说同一份动作：编辑/查看、元素编辑（html）、
// 保存、刷新。动作全部对着「屏幕上的活动文件」（地址栏的老语义），存储读取
// 与回退行为同源——两个消费面共用一个构造函数，语义不再分叉。

import { message } from 'antd'
import type { MenuProps } from 'antd'
import { CheckOutlined, DiffOutlined, EditOutlined, EyeOutlined, FolderOpenOutlined, ReloadOutlined, SaveOutlined, SearchOutlined } from '@ant-design/icons'
import { resolveFileKind } from '../../../../shared/preview/file-kind'
import { effectivePreviewMode, isDirty } from '../../stores/preview-edit'
import { DRAFT_CONVERSATION_KEY, previewTabKey, usePreviewPaneStore } from '../../stores/previewPaneStore'
import { openPreviewSearchPanel, parkPreviewPanelOpen } from '../preview/preview-cm-seam'
import { useTranslation } from '../../i18n/useTranslation'

export function usePreviewFileActions(conversationId: string | undefined): MenuProps['items'] {
  const { t } = useTranslation()
  const key = previewTabKey(conversationId)
  const convKey = conversationId ?? DRAFT_CONVERSATION_KEY
  const activePath = usePreviewPaneStore((s) => s.activeByConversation[key] ?? null)
  const tabs = usePreviewPaneStore((s) => s.tabsByConversation[key])
  const drafts = usePreviewPaneStore((s) => s.drafts)
  const previewModes = usePreviewPaneStore((s) => s.previewModes)
  const loadedTexts = usePreviewPaneStore((s) => s.loadedTexts[convKey])
  const oversized = usePreviewPaneStore((s) => s.oversized)
  const diffVisible = usePreviewPaneStore((s) => s.diffVisible[convKey])
  const agentDiffBases = usePreviewPaneStore((s) => s.agentDiffBases[convKey])

  // The menu targets the file ON SCREEN (the address bar's old ruling).
  const activeKind = activePath ? resolveFileKind(activePath, loadedTexts?.[activePath]) : null
  const editableKind = activeKind === 'markdown' || activeKind === 'text' || activeKind === 'csv' || activeKind === 'html'
  const immersiveDefaultEdit = usePreviewPaneStore((s) => s.immersiveDefaultEdit)
  const mode = activePath ? effectivePreviewMode(previewModes[activePath], activeKind, immersiveDefaultEdit) : 'view'
  const editOn = mode === 'source'
  const elementOn = mode === 'element' && activeKind === 'html'
  // markdown 的 view 态即所见即所得编辑器（2026-12-31 预览即编辑）：菜单文案
  // 对 md 说真话——去源码叫「源码」，回 view 叫「所见即所得」；其它类型维持
  // 「编辑/预览」的历史语义。
  const mdKind = activeKind === 'markdown'
  // text/代码文件的 view 态自 2027-01-01「预览即编辑」起直接可编辑，不再有
  // 编辑/预览翻转项——菜单里只保留对 md（源码/所见即所得）、html、csv 有意义
  // 的源码切换。
  const directEditKind = activeKind === 'text'
  const dirty = !!activePath && !!drafts[activePath] && isDirty(drafts[activePath])
  const oversizedActive = !!activePath && !!oversized[activePath]
  const editDisabled = !activePath || !editableKind || oversizedActive
  // Agent-change review diff toggle (2026-11-01 pivot): only meaningful when
  // a resolved base exists (an agent change is under review). ABSENT
  // diffVisible = on (auto-show), mirroring PreviewContent's read.
  const diffOn = !!activePath && (diffVisible?.[activePath] ?? true)
  const diffDisabled = !activePath || !agentDiffBases?.[activePath]

  const toggleSource = () => {
    if (!activePath || editDisabled) return
    usePreviewPaneStore.getState().setPreviewMode(activePath, editOn ? 'view' : 'source')
  }

  const toggleDiff = () => {
    if (!activePath || diffDisabled) return
    const st = usePreviewPaneStore.getState()
    st.setDiffVisible(conversationId ?? null, activePath, !diffOn)
    // 菜单的「显示改动」总是打开完整 diff（从编辑态也能一步进入审阅）。
    if (!diffOn) st.setReviewMode(conversationId ?? null, activePath, 'diff')
  }

  const toggleElement = () => {
    if (!activePath || activeKind !== 'html') return
    if (oversizedActive) {
      void message.info(t('previewPane.tooLarge'))
      return
    }
    usePreviewPaneStore.getState().setPreviewMode(activePath, elementOn ? 'view' : 'element')
  }

  const saveActive = () => {
    if (!activePath) return
    // The one save seam: PreviewPane owns the write sequence and both ⌘S in
    // the editor and this menu item meet at the event.
    window.dispatchEvent(new CustomEvent('pulsemind-preview-save', { detail: activePath }))
  }

  const dirtyPathSet = (tabs ?? [])
    .map((tab) => tab.path)
    .filter((path) => {
      const entry = drafts[path]
      return !!entry && isDirty(entry)
    })
  const saveAll = () => {
    if (dirtyPathSet.length === 0) return
    window.dispatchEvent(new CustomEvent('pulsemind-preview-save-all', { detail: { conversationId: conversationId ?? null } }))
  }

  // 查找替换（2026-11-02 合并入口）：单一入口开「查找+替换」面板，⌘F 是
  // 同一面板的键盘路径。面板的替换行由包按 readOnly 决定——只有 source 态
  // 才渲染——所以入口在 view 态先翻 source 并 park 意图（flip effect 在
  // readOnly 重配完成后开面板，替换行才在场）；CM 只在 text 的两态与其余
  // 可编辑类的 source 态挂载，翻 source 同时保证文本层在场。纯阅读搜索走
  // ⌘F（view 态面板只读、只搜不改），替换走本入口（翻转可见、走草稿/保
  // 存管线）。
  const openSearchReplace = () => {
    if (!activePath || editDisabled) return
    // text 的预览编辑直接可编辑（含替换行），无需先翻 source。
    if (!directEditKind && !editOn) {
      parkPreviewPanelOpen()
      usePreviewPaneStore.getState().setPreviewMode(activePath, 'source')
      return
    }
    openPreviewSearchPanel()
  }

  // 打开所在文件夹（2026-11-15 用户裁定收进 ⋯ 菜单）：showItemInFolder 让
  // Finder/资源管理器打开父目录并选中该文件——比 openPath（文件会被默认
  // 应用接管）更贴近「去文件所在位置看看」的意图。树行的 hover 动作
  // 「在系统中打开」(WorkspaceTree) 与地址栏的「打开」按钮各说各的语义，
  // 这里只补「定位文件所在目录」这一条。失败路径走主进程 stat 门的报错。
  const revealInFolder = () => {
    if (!activePath) return
    window.electronAPI.revealItem(activePath).catch((err: unknown) => {
      void message.error(err instanceof Error ? err.message : t('previewPane.openInOsFailed'))
    })
  }

  return [
    ...(directEditKind
      ? []
      : [
          {
            key: 'edit',
            icon: editOn ? <EyeOutlined style={{ fontSize: 13 }} /> : <EditOutlined style={{ fontSize: 13 }} />,
            label: editDisabled
              ? t('previewPane.editNotAvailable')
              : editOn
                ? mdKind
                  ? t('previewPane.wysiwyg')
                  : t('previewPane.view')
                : mdKind
                  ? t('previewPane.sourceMode')
                  : t('previewPane.edit'),
            disabled: editDisabled,
            onClick: toggleSource,
          },
        ]),
    ...(activeKind === 'html'
      ? [
          {
            key: 'element',
            icon: <CheckOutlined style={{ fontSize: 13, visibility: elementOn ? 'visible' : 'hidden' }} />,
            label: t('htmlEdit.modeToggle'),
            onClick: toggleElement,
          },
        ]
      : []),
    {
      key: 'diff',
      icon: <DiffOutlined style={{ fontSize: 13 }} />,
      label: diffOn ? t('previewPane.diffHide') : t('previewPane.diffShow'),
      disabled: diffDisabled,
      onClick: toggleDiff,
    },
    {
      key: 'searchReplace',
      icon: <SearchOutlined style={{ fontSize: 13 }} />,
      label: t('previewPane.searchReplace'),
      disabled: editDisabled,
      onClick: openSearchReplace,
    },
    { type: 'divider' as const },
    {
      key: 'save',
      icon: <SaveOutlined style={{ fontSize: 13 }} />,
      label: t('previewPane.save'),
      disabled: !dirty,
      onClick: saveActive,
    },
    {
      key: 'saveAll',
      icon: <SaveOutlined style={{ fontSize: 13 }} />,
      label: t('previewPane.saveAll'),
      disabled: dirtyPathSet.length === 0,
      onClick: saveAll,
    },
    {
      key: 'refresh',
      icon: <ReloadOutlined style={{ fontSize: 12 }} />,
      label: t('previewPane.refresh'),
      disabled: !activePath,
      onClick: () => activePath && usePreviewPaneStore.getState().bumpReload(activePath),
    },
    { type: 'divider' as const },
    {
      key: 'revealInFolder',
      icon: <FolderOpenOutlined style={{ fontSize: 13 }} />,
      label: t('previewPane.revealInFolder'),
      disabled: !activePath,
      onClick: revealInFolder,
    },
  ]
}
