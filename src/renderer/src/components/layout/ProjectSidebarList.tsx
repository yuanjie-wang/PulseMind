// ── Sidebar project list ──
// The 项目 tab of the sidebar's history area: conversations grouped per created
// project, the group header showing the project's name (the workspace dir it
// points to is unrelated to the name and shown as the header's tooltip).
// Clicking a header collapses/expands that group's conversation list (the
// former project center page is gone; creating is the welcome page's picker,
// deletion lives in the group header's hover actions). Headers are drag
// sources: dropping one commits the visual order to `projects.sort_order` and
// flips the sort mode to 'manual', so the arrangement sticks. Conversation rows
// are the shared ConversationRows, so
// they look and behave exactly like the 对话 tab's (relative time, task-status
// light, pin / rename / delete). Pre-0.4.0 conversations (the synthesized
// default project) are not listed here — they have no workspace of their own.

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { App as AntdApp, Button, Dropdown, Tooltip } from 'antd'
import type { MenuProps } from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  EllipsisOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  FullscreenOutlined,
  PlusOutlined,
  RightOutlined,
} from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { notify, notifyFailure } from '../../utils/notify'
import { PRESS_ROW_CLASS } from '../common/press'
import { CLOCK_TICK_MS, describeRelativeTimeText } from '../../utils/relative-time'
import { useProjectStore } from '../../stores/projectStore'
import ConversationRows from './ConversationRows'
import { ProjectInfoPanel } from './sidebar-info-panel'
import { hoverCardStyles, sidebarEdgeOffset } from '../common/hover-card'
import { sortProjectGroups } from './project-sort'
import { useConvLightsStore } from '../../stores/convLightsStore'
import { DEFAULT_PROJECT_ID } from '../../../../shared/types/project'
import type { Project, ProjectSortMode } from '../../../../shared/types/project'
import type { ConversationListItem } from '../../types/conversation'

/** Project hover-info title. Its status summary subscribes to the lights store
 *  with a per-project selector returning a primitive string, so a light flip in
 *  another project never re-renders this list (the old full-map subscription
 *  redrew every group header on every status change). */
function ProjectInfoTitle({
  name,
  workspaceDir,
  extraWorkspaceDirs,
  conversationCount,
  messageCount,
  firstActiveText,
  lastActiveText,
  convs
}: {
  name: string
  workspaceDir: string
  extraWorkspaceDirs?: string[]
  conversationCount: number
  messageCount: number
  firstActiveText: string | null
  lastActiveText: string | null
  convs: ConversationListItem[]
}): React.ReactElement {
  const { t } = useTranslation()
  const statusText = useConvLightsStore((s) => {
    const counts = { running: 0, waiting: 0, error: 0, unread: 0 }
    for (const c of convs) {
      const light = s.convLights[c.key]
      if (light) counts[light]++
    }
    return (['running', 'waiting', 'error', 'unread'] as const)
      .filter((k) => counts[k] > 0)
      .map((k) => `${counts[k]} ${t(`conversationSidebar.light.${k}`)}`)
      .join(' · ')
  })
  return (
    <ProjectInfoPanel
      name={name}
      workspaceDir={workspaceDir}
      extraWorkspaceDirs={extraWorkspaceDirs}
      conversationCount={conversationCount}
      messageCount={messageCount}
      firstActiveText={firstActiveText}
      lastActiveText={lastActiveText}
      statusText={statusText}
    />
  )
}

interface ProjectSidebarListProps {
  conversations: ConversationListItem[]
  activeKey: string | undefined
  /** Group order — the AppLayout dropdown writes it to settings.projectSortMode. */
  sortMode?: ProjectSortMode
  /** A drop committed a new visual order — AppLayout flips
   *  settings.projectSortMode to 'manual' so the arrangement is what shows. */
  onManualOrder?: () => void
  /** Start a new task bound to the project (AppLayout's onCreateProjectConversation). */
  onCreateTask?: (projectId: string) => void
  /** Open the project's edit modal (AppLayout owns the ProjectModal). */
  onEditProject?: (project: Project) => void
  /** Open the project's immersive window (tree | preview | chat in its own
   *  window). The optional conversation id focuses that conversation in the
   *  window (used by the conversation rows' ⋯ menu). Absent hides the menu
   *  item. */
  onEnterImmersive?: (project: Project, conversationId?: string) => void
  onOpenConversation: (key: string) => void
  onDelete: (key: string) => void
  onRename: (key: string, newLabel: string) => void
  onTogglePin: (key: string, pinned: boolean) => void
  /** Pop out into its own window (PLAN-conversation-popout); absent hides the
   *  menu item. */
  onPopout?: (key: string, label: string) => void
}

function ProjectSidebarList({
  conversations,
  activeKey,
  sortMode = 'created',
  onManualOrder,
  onCreateTask,
  onEditProject,
  onEnterImmersive,
  onOpenConversation,
  onDelete,
  onRename,
  onTogglePin,
  onPopout
}: ProjectSidebarListProps): React.ReactElement {
  const { t } = useTranslation()
  const { modal } = AntdApp.useApp()
  const projects = useProjectStore((s) => s.projects)
  const reload = useProjectStore((s) => s.reload)
  // Collapsed group headers — a Set so toggling is O(1) and unknown ids read
  // as expanded. Local state: a fresh mount (each tab switch) starts expanded.
  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set())
  // The hovered group header — its hover actions swap in for the conv count.
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  // The project whose ⋯ menu is open. Controlled (like ConversationRows'
  // openMenuKey) for two reasons: hover-trigger + controlled open is the
  // conversation row's exact idiom, and the reveal condition below must keep
  // the trigger MOUNTED while the menu is open — an unmount mid-hover kills
  // the overlay, which is what a click-trigger + hover-only reveal used to do
  // (the pointer leaves the row on its way to the menu).
  const [openMenuId, setOpenMenuId] = useState<string | null>(null)
  // HTML5 drag state: which header is being dragged, and where it would land.
  // The half-of-the-row the pointer is over picks before/after; the indicator
  // is an inset box-shadow so the insertion line never shifts the row 2px.
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<{ id: string; after: boolean } | null>(null)
  const dragIdRef = useRef<string | null>(null)
  // 侧栏悬停面板贴 Sider 右缘（同 ConversationRows 2026-12-18 裁定）：只在
  // 当前悬停的项目行上打开，所以整张列表共用一个 offset 状态即可，行 hover
  // 时从该行名称 span（data-project-hover-anchor）现量。
  const [panelOffsetX, setPanelOffsetX] = useState<number | null>(null)

  // Mounts only while the 项目 tab is active, so every tab switch reloads
  // through the shared store (which also carries renames made elsewhere).
  useEffect(() => { void reload() }, [reload])

  // The hover panel's relative time needs a ticking clock (the same one the
  // conversation rows run); a minute-granularity refresh is enough.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  // Sorted groups. Declared above handleDrop, which reads it inside the drop
  // handler: a manual useMemo referenced before its declaration is the one
  // shape React Compiler cannot preserve (react-hooks/preserve-manual-
  // memoization), and that diagnostic opts the whole component out of
  // compilation. No hook sits between here and the old position, so the move
  // leaves hook order untouched.
  const sorted = useMemo(
    () => sortProjectGroups(
      projects
        .filter((p) => p.id !== DEFAULT_PROJECT_ID)
        .map((project) => ({
          project,
          conversations: conversations.filter((c) => c.projectId === project.id)
        })),
      sortMode
    ),
    [projects, conversations, sortMode]
  )

  // Toggle a group's conversation list; unknown ids read as expanded.
  const toggleCollapse = (projectId: string): void => {
    setCollapsedIds((prev) => {
      const next = new Set(prev)
      if (next.has(projectId)) next.delete(projectId)
      else next.add(projectId)
      return next
    })
  }

  // ── drag-to-reorder ──
  // The order committed is the CURRENT visual order (whatever sort mode
  // produced it) with the dragged row moved — so dragging inside a 'name'
  // sort freezes that order as the manual one, which is what "put this one
  // here" means. Order matters: the DB write first, then the mode flip, then
  // the store reload re-reads the persisted order.
  const handleDrop = async (): Promise<void> => {
    const dragged = dragIdRef.current
    const target = dropAt
    setDragId(null)
    setDropAt(null)
    dragIdRef.current = null
    if (!dragged || !target || dragged === target.id) return
    const ids = sorted.map((g) => g.project.id)
    const from = ids.indexOf(dragged)
    let insertAt = ids.indexOf(target.id)
    if (from < 0 || insertAt < 0) return
    ids.splice(from, 1)
    // After the splice the target's own index shifts when it sat BELOW the
    // dragged row; recompute rather than reuse the pre-splice one.
    insertAt = ids.indexOf(target.id) + (target.after ? 1 : 0)
    ids.splice(insertAt, 0, dragged)
    try {
      await window.electronAPI.projectReorder(ids)
      onManualOrder?.()
      await reload()
    } catch (err) {
      notifyFailure('project.reorder', err, t('notify.saveFailed'))
    }
  }
  const handleDragOver = (e: React.DragEvent, projectId: string): void => {
    if (!dragIdRef.current || dragIdRef.current === projectId) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    const rect = e.currentTarget.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    setDropAt((prev) => (prev && prev.id === projectId && prev.after === after ? prev : { id: projectId, after }))
  }

  // Mirrors ProjectView's delete flow: confirm, then the DB cascade removes the
  // project's conversations — each onDelete call drops them from the in-memory
  // list (and disposes engines) so the sidebar never shows ghosts.
  const removeProject = (project: Project, convs: ConversationListItem[]): void => {
    modal.confirm({
      // 走 i18n（2026-12-12 Nielsen 审查 P1）：破坏性决策点曾整段硬编码中文，
      // 英文界面下弹出中文确认框；按钮用语对齐其余删除面（删除/取消）。
      title: t('appLayout.projectDeleteTitle', { name: project.name }),
      content: convs.length > 0
        ? t('appLayout.projectDeleteWithConversations', { count: convs.length })
        : t('appLayout.projectDeleteEmpty'),
      okText: t('common.delete'),
      okButtonProps: { danger: true },
      cancelText: t('common.cancel'),
      onOk: async () => {
        // 删除失败要看得见且确认框保持开着（2026-12-12 Nielsen 审查 P2）：原来
        // 无捕获，用户只看到弹窗关了、列表没变——同文件拖拽排序失败倒有提示。
        try {
          await window.electronAPI.projectDelete(project.id)
        } catch (err) {
          notifyFailure('project.delete', err, t('notify.deleteFailed'))
          throw err
        }
        convs.forEach((c) => onDelete(c.key))
        void reload()
      },
    })
  }

  // 在系统文件管理器中打开项目工作区目录：同会话行同名菜单项，目录存在才
  // 打开，缺失给提示、失败走 notifyFailure。
  const openProjectWorkspace = async (project: Project): Promise<void> => {
    try {
      const stat = await window.electronAPI.getFileStat(project.workspaceDir)
      if (!stat || !stat.isDirectory) {
        notify.info(t('appLayout.projectWorkspaceMissing'))
        return
      }
      await window.electronAPI.openFolder(project.workspaceDir)
    } catch (err) {
      notifyFailure('project.openWorkspace', err, t('appLayout.projectWorkspaceFailed'))
    }
  }

  // The row's ⋯ menu (2026-10-30): 沉浸模式 leads (it is the reason the row
  // grew a menu), then a divider, then the bookkeeping actions — open
  // workspace, edit, delete last and marked danger, matching every other
  // 更多 menu in the app. Each item closes the menu FIRST
  // (setOpenMenuId(null)): with a controlled `open` antd does not auto-close
  // on item click — the same contract as ConversationRows' menuFor.
  const projectMenu = (project: Project, convs: ConversationListItem[]): MenuProps => ({
    items: [
      ...(onEnterImmersive
        ? [{ key: 'immersive', label: t('appLayout.enterImmersive'), icon: <FullscreenOutlined /> }]
        : []),
      { type: 'divider' as const },
      { key: 'openWorkspace', label: t('appLayout.openWorkspace'), icon: <FolderOpenOutlined /> },
      { key: 'edit', label: t('appLayout.editProject'), icon: <EditOutlined /> },
      { key: 'delete', label: t('appLayout.deleteProject'), icon: <DeleteOutlined />, danger: true },
    ],
    onClick: ({ key }) => {
      setOpenMenuId(null)
      if (key === 'immersive') onEnterImmersive?.(project)
      else if (key === 'openWorkspace') void openProjectWorkspace(project)
      else if (key === 'edit') onEditProject?.(project)
      else if (key === 'delete') removeProject(project, convs)
    },
  })

  if (sorted.length === 0) {
    return (
      <div style={{ padding: '16px 0', color: 'var(--pm-text-muted)', fontSize: 12, textAlign: 'center' }}>
        {t('appLayout.noProjects')}
      </div>
    )
  }

  return (
    <div style={{ padding: '2px 8px 8px' }}>
      {sorted.map(({ project, conversations: convs }, idx) => {
        const collapsed = collapsedIds.has(project.id)
        // Hover panel facts, all off the already-loaded group (no IPC): the
        // newest conversation time is the project's real 最近活动 — the
        // project row's own updatedAt only moves on metadata edits.
        const latestAt = convs.reduce<string | undefined>(
          (max, c) => ((c.updatedAt ?? '') > (max ?? '') ? c.updatedAt : max),
          undefined
        )
        const lastActiveText = describeRelativeTimeText(latestAt, now, t)
        // 首次活动 = 组内最早建立的会话（ISO 字符串可直接比大小），与
        // 最近活动同一套模糊描述（刚 / N分钟前 / N天前，更早才落到日期）。
        const earliestAt = convs.reduce<string | undefined>(
          (min, c) => (c.createdAt && (!min || c.createdAt < min) ? c.createdAt : min),
          undefined
        )
        const firstActiveText = describeRelativeTimeText(earliestAt, now, t)
        const messageTotal = convs.reduce((sum, c) => sum + (c.messageCount ?? 0), 0)
        return (
          <div key={project.id}>
            {/* 项目行的上下边距：组间留白是 marginTop 与上一组末行 2px
                marginBottom 的折叠（取 max，不叠加），首组头不加——列表起点
                须与对话 Tab 的 2px wrapper padding 对齐，切换 Tab 不跳动。 */}
            <div
              data-project-header={project.id}
              onClick={() => toggleCollapse(project.id)}
              draggable
              onDragStart={(e) => {
                dragIdRef.current = project.id
                setDragId(project.id)
                e.dataTransfer.effectAllowed = 'move'
                // Firefox requires data to be set for a drag to start at all;
                // Electron/Chromium starts regardless, the payload is just
                // never read back — the ref above is the source of truth.
                e.dataTransfer.setData('text/plain', project.id)
              }}
              onDragEnd={() => { dragIdRef.current = null; setDragId(null); setDropAt(null) }}
              onDragOver={(e) => handleDragOver(e, project.id)}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                  setDropAt((prev) => (prev?.id === project.id ? null : prev))
                }
              }}
              onDrop={(e) => { e.preventDefault(); void handleDrop() }}
              className={PRESS_ROW_CLASS}
              style={{
                display: 'flex', alignItems: 'center', gap: 8,
                padding: '6px 8px', margin: idx === 0 ? '0 0 2px' : '8px 0 2px', borderRadius: 6, cursor: 'pointer',
                fontSize: 12, fontWeight: 600, color: 'var(--pm-text-muted)', userSelect: 'none',
                lineHeight: '20px',
                transition: 'background 0.2s, filter 0.12s ease, opacity 0.12s ease',
                background: hoveredId === project.id || openMenuId === project.id ? 'var(--pm-hover-weak)' : 'transparent',
                opacity: dragId === project.id ? 0.4 : undefined,
                boxShadow: dropAt?.id === project.id
                  ? `inset 0 ${dropAt?.after ? '-' : ''}2px 0 var(--pm-link)`
                  : undefined
              }}
              onMouseEnter={(e) => {
                setHoveredId(project.id)
                const anchor = e.currentTarget.querySelector('[data-project-hover-anchor]')
                const next = sidebarEdgeOffset(anchor)
                setPanelOffsetX((prev) => (prev === next ? prev : next))
              }}
              onMouseLeave={() => setHoveredId(null)}
            >
              <RightOutlined
                style={{
                  fontSize: 11, color: 'var(--pm-text-faint)', flexShrink: 0,
                  transition: 'transform 0.15s',
                  transform: collapsed ? 'rotate(0deg)' : 'rotate(90deg)'
                }}
              />
              <FolderOutlined style={{ fontSize: 13, color: 'var(--pm-text-muted)', flexShrink: 0 }} />
              {/* Hover info panel (2026-12-04): attached to the NAME, not the
                  header row — the row also carries the hover action cluster and
                  drag-to-reorder, and a row-wide tooltip would both fight the
                  menu and pop up mid-drag. `open=false` while dragging closes
                  one that was already showing. */}
              <Tooltip
                title={
                  <ProjectInfoTitle
                    name={project.name}
                    workspaceDir={project.workspaceDir}
                    extraWorkspaceDirs={project.extraWorkspaceDirs}
                    conversationCount={convs.length}
                    messageCount={messageTotal}
                    firstActiveText={firstActiveText}
                    lastActiveText={lastActiveText}
                    convs={convs}
                  />
                }
                placement="right"
                mouseEnterDelay={1}
                arrow={false}
                align={panelOffsetX == null ? undefined : { offset: [panelOffsetX, 0] }}
                open={dragId === project.id ? false : undefined}
                styles={hoverCardStyles(420)}
              >
                <span data-project-hover-anchor style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {project.name}
                </span>
              </Tooltip>
              {/* Hover: 新建任务 stays a direct button (the frequent action);
                  everything else folds into ⋯ (2026-10-30) — the row's three
                  inline icons made the 20px line box busy, and 沉浸模式 needs a
                  home. The cluster stops propagation so the row click stays
                  collapse-only, and it stays mounted while the menu is open
                  (reveal = hovered || menuOpen — the conversation row's exact
                  contract), so reaching for the menu cannot unmount it. */}
              {/* Fixed action slot (42px = two 20px icons + 2px gap), same
                  contract as ConversationRows: reserved even while idle so
                  hovering never squeezes the title sideways. The cluster is
                  still conditionally mounted so its buttons stay out of the
                  tab order when hidden. */}
              <span
                style={{
                  width: 42, height: 20, flexShrink: 0,
                  display: 'inline-flex', alignItems: 'center', justifyContent: 'flex-end',
                }}
              >
                {(hoveredId === project.id || openMenuId === project.id) && (
                  <span
                    className="project-row-actions"
                    onClick={(e) => e.stopPropagation()}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
                  >
                    <Tooltip title={t('menu.newTask')}>
                      <Button
                        type="text"
                        className="project-row-action"
                        icon={<PlusOutlined style={{ fontSize: 13 }} />}
                        disabled={!onCreateTask}
                        onClick={() => onCreateTask?.(project.id)}
                      />
                    </Tooltip>
                    <Dropdown
                      menu={projectMenu(project, convs)}
                      open={openMenuId === project.id}
                      onOpenChange={(open) => setOpenMenuId(open ? project.id : null)}
                      // No placement: antd's default bottomLeft, exactly what the
                      // conversation row uses (it passes none either) — a
                      // bottomRight here opened the menu toward the row's left
                      // while the conversation menu grew rightward (2026-10-30
                      // 「一个向左下、一个向右下」).
                      trigger={['hover']}
                    >
                      <Button
                        type="text"
                        className="project-row-action"
                        data-project-more={project.id}
                        icon={<EllipsisOutlined style={{ fontSize: 14 }} />}
                        aria-label={t('appLayout.moreProjectActions')}
                      />
                    </Dropdown>
                  </span>
                )}
              </span>
            </div>
            {!collapsed && (convs.length === 0 ? (
              <div style={{ padding: '2px 8px 6px 24px', color: 'var(--pm-text-faint)', fontSize: 12 }}>
                {t('appLayout.noProjectConversations')}
              </div>
            ) : (
              <ConversationRows
                conversations={convs}
                activeKey={activeKey}
                onSelect={onOpenConversation}
                onDelete={onDelete}
                onRename={onRename}
                onTogglePin={onTogglePin}
                onPopout={onPopout}
                onEnterImmersive={onEnterImmersive ? (conv) => onEnterImmersive(project, conv.key) : undefined}
              />
            ))}
          </div>
        )
      })}
      <style>{`
        /* Project-row hover actions: icon-only, sized to the row's 20px line box
           so hovering never grows the row. */
        .project-row-action {
          background: transparent !important;
          border: none !important;
          box-shadow: none !important;
          width: 20px !important;
          height: 20px !important;
          padding: 0 !important;
          display: inline-flex !important;
          align-items: center !important;
          justify-content: center !important;
          color: var(--pm-text-muted) !important;
          transition: color 0.12s ease, background 0.12s ease;
        }
        .project-row-action:hover {
          color: var(--pm-ink) !important;
          background: var(--pm-hover) !important;
        }
        @keyframes pm-project-actions-in {
          from { opacity: 0; transform: translateX(2px); }
          to { opacity: 1; transform: translateX(0); }
        }
        .project-row-actions {
          animation: pm-project-actions-in 0.12s ease-out;
        }
        @media (prefers-reduced-motion: reduce) {
          .project-row-actions { animation: none; }
        }
        .project-row-action:disabled {
          color: var(--pm-text-disabled) !important;
        }
        .project-row-action-danger:hover {
          /* Grey, not red: destructive actions stay neutral (matches the
             Button.colorError grey in buildAntdTheme). */
          color: var(--pm-text-secondary) !important;
        }
      `}</style>
    </div>
  )
}

export default React.memo(ProjectSidebarList)
