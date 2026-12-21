// ── 会话行「打开工作区」（2026-12-21） ──
// 侧栏会话行「更多操作」新增「打开工作区」：点击时从 DB 现查会话的
// workspace_dir（新建会话的列表条目可能还没带上字段），目录确实存在才交给
// shell.openPath 打开；缺失给提示、失败走 notifyFailure，绝不为了打开而 mkdir
// （mint 但未使用的目录 / 已删除的悬空 worktree 路径不能被复活）。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { IPC_CHANNELS } from '../src/shared/ipc-channels'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')

const ROWS = 'src/renderer/src/components/layout/ConversationRows.tsx'
const BRIDGE = 'src/shared/types/electron-bridge.ts'
const PRELOAD = 'src/preload/index.ts'
const HANDLER = 'src/main/ipc/conversation.handler.ts'
const ZH = 'src/renderer/src/i18n/locales/zh.ts'
const EN = 'src/renderer/src/i18n/locales/en.ts'

describe('conversation open workspace: IPC wiring', () => {
  it('channel 常量值为 conversation:get-workspace-dir', () => {
    expect(IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR).toBe('conversation:get-workspace-dir')
  })

  it('main handler 接在 getConversationWorkspaceDir 上（passThrough 兜底 null）', () => {
    const handler = src(HANDLER)
    expect(handler).toContain('getConversationWorkspaceDir,')
    expect(handler).toContain('IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR')
    expect(handler).toMatch(/passThrough\(IPC_CHANNELS\.CONVERSATION_GET_WORKSPACE_DIR, \(id: string\) => getConversationWorkspaceDir\(id\), null\)/)
  })

  it('preload 与 bridge 类型同在', () => {
    expect(src(PRELOAD)).toContain(
      "getConversationWorkspaceDir: (id: string): Promise<string | null> =>\n    ipcRenderer.invoke(IPC_CHANNELS.CONVERSATION_GET_WORKSPACE_DIR, id)"
    )
    expect(src(BRIDGE)).toContain('getConversationWorkspaceDir: (id: string) => Promise<string | null>')
  })
})

describe('conversation open workspace: row menu', () => {
  const rows = src(ROWS)

  it('菜单项 key/图标/文案/清菜单闭合', () => {
    expect(rows).toContain("FolderOpenOutlined")
    expect(rows).toContain("key: 'openWorkspace'")
    expect(rows).toContain("label: t('conversationSidebar.openWorkspace')")
    expect(rows).toContain("onClick: () => { setOpenMenuKey(null); void openWorkspace(conv) }")
  })

  it('点击现查 DB、目录存在才打开、失败可见、不创建目录', () => {
    expect(rows).toContain("await window.electronAPI.getConversationWorkspaceDir(conv.key)")
    expect(rows).toContain("await window.electronAPI.getFileStat(dir)")
    expect(rows).toContain('if (!stat || !stat.isDirectory)')
    expect(rows).toContain("notify.info(t('conversationSidebar.openWorkspaceMissing'))")
    expect(rows).toContain("await window.electronAPI.openFolder(dir)")
    expect(rows).toContain("notifyFailure('conversationSidebar.openWorkspace', err, t('conversationSidebar.openWorkspaceFailed'))")
    expect(rows).not.toContain('createDir(')
    expect(rows).not.toContain('mkdir(')
  })

  it('中英文文案齐全', () => {
    expect(src(ZH)).toContain("openWorkspace: '在系统中打开工作区'")
    expect(src(ZH)).toContain('openWorkspaceMissing:')
    expect(src(ZH)).toContain('openWorkspaceFailed:')
    expect(src(EN)).toContain("openWorkspace: 'Open Workspace in System'")
    expect(src(EN)).toContain('openWorkspaceMissing:')
    expect(src(EN)).toContain('openWorkspaceFailed:')
  })
})
