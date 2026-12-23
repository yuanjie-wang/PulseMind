/**
 * 项目会话行的 ⋯ 菜单新增「进入沉浸模式」（2026-12-22 user 裁定）：左侧边栏
 * 会话列表里，属于项目的会话在其「更多」菜单中也能直接进入沉浸窗口，并且
 * 目标就是该会话——已有项目窗口则拉起并切换，否则带 `?project=…&conv=…`
 * 新建并直接 boot 到该会话。
 *
 * 本文件钉：菜单项条件/顺序/清菜单闭合 + 项目列表把会话 id 传给回调 +
 * AppLayout/App 接线 + IPC 三处签名与项目窗口 query/切换 + PopoutApp 初始
 * 会话优先级（带失效回落）。
 */
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { JSDOM } from 'jsdom'

const ROOT = join(process.cwd(), 'src')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

const ROWS = 'renderer/src/components/layout/ConversationRows.tsx'
const PROJECT_LIST = 'renderer/src/components/layout/ProjectSidebarList.tsx'
const LAYOUT = 'renderer/src/components/layout/AppLayout.tsx'
const APP = 'renderer/src/App.tsx'
const PRELOAD = 'preload/index.ts'
const BRIDGE = 'shared/types/electron-bridge.ts'
const HANDLER = 'main/ipc/popout.handler.ts'
const WINDOW = 'main/popout-window.ts'
const POPOUT = 'renderer/src/popout/PopoutApp.tsx'
const MAIN = 'renderer/src/main.tsx'

describe('conversation row ⋯ menu: immersive entry', () => {
  const rows = read(ROWS)

  it('project conversations get an immersive item first; absent callback / loose conversations hide it', () => {
    expect(rows).toContain('FullscreenOutlined')
    expect(rows).toContain('onEnterImmersive?: (conv: ConversationListItem) => void')
    expect(rows).toContain('...(onEnterImmersive && conv.projectId ? [{')
    expect(rows).toContain("label: t('appLayout.enterImmersive')")
    expect(rows).toContain("key: 'immersive'")
    // Controlled open: an item click must clear the open key itself, and it
    // passes the clicked conversation (the handler opens the project window
    // directly on it).
    expect(rows).toContain("onClick: () => { setOpenMenuKey(null); onEnterImmersive(conv) }")
    // The existing items stay intact.
    expect(rows).toContain("key: 'popout'")
    expect(rows).toContain("key: 'openWorkspace'")
    expect(rows).toContain("key: 'pin'")
    expect(rows).toContain("key: 'rename'")
    expect(rows).toContain("key: 'delete'")
    // Project tab only: the chats tab passes no callback and its loose rows
    // have no projectId anyway.
    expect(rows).not.toContain('onEnterImmersive={(project)')
  })

  it('the project group forwards its project + the row conversation id', () => {
    const list = read(PROJECT_LIST)
    expect(list).toContain('onEnterImmersive?: (project: Project, conversationId?: string) => void')
    expect(list).toContain(
      'onEnterImmersive={onEnterImmersive ? (conv) => onEnterImmersive(project, conv.key) : undefined}',
    )
  })
})

describe('App wiring: target conversation survives the sidebar → IPC path', () => {
  it('AppLayout threads the optional conversation id through the memoized prop mirror', () => {
    const layout = read(LAYOUT)
    expect(layout).toContain('onEnterProjectWindow?: (projectId: string, name: string, conversationId?: string) => void')
    expect(layout).toContain(
      'onEnterImmersive={(project, conversationId) => onEnterProjectWindow?.(project.id, project.name, conversationId)}',
    )
    expect(layout).toContain(
      'const onEnterProjectWindow = useCallback((projectId: string, name: string, conversationId?: string) => latestProps.current.onEnterProjectWindow?.(projectId, name, conversationId), [])',
    )
  })

  it('App focuses/switches an existing project window first, then opens with the target', () => {
    const app = read(APP)
    const handler = app.slice(app.indexOf('const handleEnterProjectWindow ='), app.indexOf('return (', app.indexOf('const handleEnterProjectWindow =')))
    expect(handler).toContain('if (conversationId)')
    expect(handler).toContain(
      'window.electronAPI.projectWindowFocusConversation(projectId, conversationId).catch(() => false)',
    )
    expect(handler.indexOf('projectWindowFocusConversation')).toBeLessThan(
      handler.indexOf('projectWindowOpen(projectId, name, conversationId)'),
    )
    expect(handler).toContain('if (taken) return')
  })
})

describe('IPC chain: projectWindowOpen takes an optional conversation id', () => {
  it('preload + bridge + handler forward the third argument', () => {
    expect(read(PRELOAD)).toContain('projectWindowOpen: (projectId: string, name?: string, convId?: string)')
    expect(read(PRELOAD)).toContain(
      'ipcRenderer.invoke(IPC_CHANNELS.PROJECT_WINDOW_OPEN, projectId, name, convId)',
    )
    expect(read(BRIDGE)).toContain(
      'projectWindowOpen: (projectId: string, name?: string, convId?: string) => Promise<void>',
    )
    const handler = read(HANDLER)
    expect(handler).toContain(
      'ipcMain.handle(IPC_CHANNELS.PROJECT_WINDOW_OPEN, (_event, projectId: string, name?: string, convId?: string) => {',
    )
    expect(handler).toContain('void openProjectWindow(projectId, name, convId)')
  })

  it('main switches an already-open window and passes ?conv= to a new one', () => {
    const win = read(WINDOW)
    const body = win.slice(win.indexOf('export async function openProjectWindow'))
    expect(body).toContain('conversationId?: string')
    expect(body).toContain('IPC_CHANNELS.POPOUT_SWITCH')
    expect(body).toContain('{ sessionId: conversationId }')
    expect(body).toContain("if (conversationId) devUrl.searchParams.set('conv', conversationId)")
    expect(body).toContain(
      'query: conversationId ? { project: projectId, conv: conversationId } : { project: projectId }',
    )
  })

  it('boot parses the optional conv query and main.tsx passes it to PopoutApp', () => {
    expect(read(MAIN)).toContain(
      '<PopoutApp projectId={project.projectId} initialConvId={project.convId} />',
    )
    expect(read('renderer/src/popout/boot.ts')).toContain("const convId = params.get('conv')")
  })
})

describe('PopoutApp project boot picks the requested conversation', () => {
  it('prefers initialConvId when it belongs to the project, else falls back to the latest', () => {
    const pop = read(POPOUT)
    expect(pop).toContain('initialConvId?: string')
    expect(pop).toContain('<PopoutContent fixedConvId={convId} projectId={projectId} initialConvId={initialConvId} />')
    expect(pop).toContain(
      'const preferred = initialConvId && mine.some((c) => c.id === initialConvId)',
    )
    expect(pop).toContain(': mine[0].id')
    expect(pop).toContain('setConvId(preferred)')
  })
})

describe('boot parseProjectParam: conv parameter', () => {
  const importWithSearch = async (search: string): Promise<typeof import('../src/renderer/src/popout/boot')> => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: `http://localhost/${search}` })
    ;(globalThis as unknown as { window: unknown }).window = dom.window
    vi.resetModules()
    return import('../src/renderer/src/popout/boot')
  }

  it('returns convId when present and omits the key otherwise', async () => {
    const withConv = await importWithSearch('?project=proj_1&conv=conv_9')
    expect(withConv.parseProjectParam()).toEqual({ projectId: 'proj_1', convId: 'conv_9' })
    const withoutConv = await importWithSearch('?project=proj_1')
    expect(withoutConv.parseProjectParam()).toEqual({ projectId: 'proj_1' })
  })
})
