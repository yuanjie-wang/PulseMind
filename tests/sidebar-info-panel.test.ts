// ── Sidebar hover info panel (2026-12-04) ──
// 悬浮在侧栏会话行 / 项目头的名称上时，浮出同一套「项目 / 状态 / 消息 / 最后
// 活动」卡片。本文件钉的是接线与口径，不测像素：
//   - 会话面板四行 = 所属项目、状态、消息数、最后活动（精简版，用户裁定）；
//   - 项目面板把同一批事实按组汇总（最新会话时间、消息总数、状态计数）；
//   - 数据来自已加载的侧栏列表（messageCount 由 listConversations 提供），
//     不为 hover 新增 IPC；
//   - 浮窗挂在名称区而不是整行（右侧 hover 会变成 ⋯ 菜单，拖拽也不能弹窗）。

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(process.cwd(), 'src')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const panel = read('renderer/src/components/layout/sidebar-info-panel.tsx')
const rows = read('renderer/src/components/layout/ConversationRows.tsx')
const projects = read('renderer/src/components/layout/ProjectSidebarList.tsx')
const listType = read('renderer/src/types/conversation.ts')
const persistence = read('renderer/src/hooks/useConversationPersistence.ts')
const zh = read('renderer/src/i18n/locales/zh.ts')
const en = read('renderer/src/i18n/locales/en.ts')

describe('conversation hover panel: 精简版 rows', () => {
  it('renders project / status / message count / first active / last active', () => {
    expect(panel).toContain("t('conversationSidebar.infoProject')")
    expect(panel).toContain("t('conversationSidebar.infoStatus')")
    expect(panel).toContain("t('conversationSidebar.infoMessages')")
    expect(panel).toContain("t('conversationSidebar.infoFirstActive')")
    expect(panel).toContain("t('conversationSidebar.infoLastActive')")
    // 状态键随灯态走；无灯 = 空闲。
    expect(panel).toContain('conversationSidebar.light.${light ?? \'idle\'}')
    // 首次活动与最后活动同一套模糊描述（相对时长，更早才落到日期）。
    expect(panel).toContain('firstActiveText')
    expect(rows).toContain('firstActiveText={describeRelativeTimeText(conv.createdAt, now, t)}')
  })

  it('the list item carries messageCount and createdAt from the IPC payload', () => {
    // ConversationIndexEntry 一直在查 messageCount / createdAt（listConversations
    // 的 COUNT 子查询与 created_at 列），渲染端此前没接——面板要显示它，就必须
    // 沿列表条目带过来。
    expect(listType).toContain('messageCount?: number')
    expect(listType).toContain('createdAt?: string')
    expect(persistence).toContain('messageCount: c.messageCount')
    expect(persistence).toContain('createdAt: c.createdAt')
  })

  it('App.tsx does not drop messageCount / createdAt when handing the list to AppLayout', () => {
    // 2026-12-04 用户实报「消息全是横杠」的真因：AppLayout 的 conversations
    // prop 在 App.tsx 里被重新 map 成裁剪视图，漏了这一个字段，前面两站
    // （IPC / reloadConversations）明明都有数。这里钉住最后一站。
    const app = read('renderer/src/App.tsx')
    const mapStart = app.indexOf('const sidebarConversations')
    const layoutMap = app.slice(mapStart >= 0 ? mapStart : app.indexOf('<AppLayout'), app.indexOf('activeConversationKey='))
    expect(layoutMap).toContain('key: c.key')
    expect(layoutMap).toContain('messageCount: c.messageCount')
    expect(layoutMap).toContain('createdAt: c.createdAt')
  })
})

describe('conversation row wiring', () => {
  it('the tooltip sits on the title span, and the native label title is gone', () => {
    // 右侧槽位 hover 会切成 ⋯ 菜单；整行 Tooltip 会在鼠标移向菜单的路上弹出。
    expect(rows).toContain('<ConversationInfoPanel')
    expect(rows).toContain('label={label}')
    expect(rows).toContain('projectName={projectName}')
    expect(rows).toContain('messageCount={messageCount}')
    expect(rows).not.toContain('title={label}')
    // 项目名从共享 project store 取，未知（松散会话/加载中）回落「未归属项目」。
    expect(rows).toContain('useProjectStore((s) => s.projects)')
    expect(rows).toContain('projects.find((p) => p.id === conv.projectId)?.name')
  })

  it('opens to the right, flush against the sidebar edge, with no arrow', () => {
    // 2026-12-18 user「放到右侧而不是上方，也就是盖在主交互区上」→「位置再
    // 靠右，贴住左侧边栏的边缘，不要压住左侧边栏」「去掉小三角」「背景不
    // 透明度100%」。
    expect(rows).toContain('placement="right"')
    expect(rows).not.toContain('PANEL_CENTER_OFFSET_X')
    expect(rows).toContain('arrow={false}')
    expect(rows).toContain('sidebarEdgeOffset(panelAnchorRef.current)')
    expect(rows).toContain('align={panelOffsetX == null ? undefined : { offset: [panelOffsetX, 0] }}')
    expect(rows).toContain('styles={hoverCardStyles(420)}')
    expect(rows).toContain('arrow={false}')
  })

  it('needs no float-overlay avoidance hook under the webview host', () => {
    // 2026-12-18 user「当主交互区为浏览器时，不要进行规避」：webview pivot
    // 后浏览器是渲染端 DOM 子层（z-index 5），浮层天然盖在其上，旧规避
    // hook 已随遮挡规避链路整体拆除。
    expect(() => read('renderer/src/hooks/useFloatOverlayShift.ts')).toThrow()
    expect(panel).toContain('data-pm-sidebar-info-panel')
  })
})

describe('project header wiring', () => {
  it('replaces the workspace native title with the aggregate panel', () => {
    expect(projects).toContain('<ProjectInfoPanel')
    expect(projects).toContain('workspaceDir={project.workspaceDir}')
    expect(projects).not.toContain('title={project.workspaceDir}')
  })

  it('opens the project panel to the right for the same sidebar hover behavior', () => {
    expect(projects).toContain('placement="right"')
    expect(projects).not.toContain('PANEL_CENTER_OFFSET_X')
    expect(projects).toContain('arrow={false}')
    expect(projects).toContain("querySelector('[data-project-hover-anchor]')")
    expect(projects).toContain('align={panelOffsetX == null ? undefined : { offset: [panelOffsetX, 0] }}')
    expect(projects).toContain('styles={hoverCardStyles(420)}')
    expect(projects).toContain('arrow={false}')
  })

  it('shortens a deep workspace path to its tail instead of wrapping the card wider', () => {
    // 2026-12-04 user「工作区太长，会把浮窗撑开」：路径单行取尾段（…/a/b/c），
    // 不再走 wrap 分支把卡片撑宽撑高；存盘路径本身不动（只改展示）。
    expect(panel).toContain("import { shortenPathForDisplay } from '../../../../shared/workspace-path'")
    expect(panel).toContain('shortenPathForDisplay(workspaceDir)')
    expect(panel).not.toContain('wrap: true')
  })

  it('aggregates the group: oldest/newest conversation, message total, status counts', () => {
    // 项目行自己的 updatedAt 只在编辑元数据时变，最近活动必须取会话的最大值；
    // 首次活动对称取最早 createdAt。
    expect(projects).toContain('convs.reduce<string | undefined>')
    expect(projects).toContain('const earliestAt = convs.reduce<string | undefined>')
    expect(projects).toContain('const firstActiveText = describeRelativeTimeText(earliestAt, now, t)')
    expect(projects).toContain('firstActiveText={firstActiveText}')
    expect(projects).toContain('messageTotal = convs.reduce((sum, c) => sum + (c.messageCount ?? 0), 0)')
    expect(projects).toContain("(['running', 'waiting', 'error', 'unread'] as const)")
    expect(projects).toContain('conversationSidebar.light.${k}')
  })

  it('the panel closes while the header is being dragged to reorder', () => {
    expect(projects).toContain('open={dragId === project.id ? false : undefined}')
  })
})

describe('i18n keys exist in both locales', () => {
  for (const key of [
    'infoProject',
    'infoStatus',
    'infoMessages',
    'infoFirstActive',
    'infoLastActive',
    'infoWorkspace',
    'infoConversations',
    'noProject',
    'messageCount',
    'conversationCount',
  ]) {
    it(key, () => {
      expect(zh).toContain(`${key}:`)
      expect(en).toContain(`${key}:`)
    })
  }
  it('light labels cover all four states plus idle', () => {
    for (const key of ['running', 'waiting', 'error', 'unread', 'idle']) {
      expect(zh).toContain(`${key}:`)
      expect(en).toContain(`${key}:`)
    }
  })
})
