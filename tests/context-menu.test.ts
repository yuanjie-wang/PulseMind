/**
 * P0 右键四刀（2026-12-16）：输入框原生编辑菜单 / 消息气泡右键 / 文件树行
 * 右键 / 文件·网页 chip 右键。本仓此前只有两处右键（会话行、文件页签），四
 * 刀全部照抄同一范式（antd Dropdown trigger=['contextMenu'] + 菜单工厂），
 * 这里钉的是接线与架构决定，不是菜单模型：
 *  - 输入框那刀的调度权全在渲染端（installEditableContextMenu 唯一入口，
 *    defaultPrevented 让路给自定义菜单面），主进程只按 IPC 弹、绝不挂
 *    webContents 'context-menu' 自动兜底——选中文本时右键自定义菜单面会双开；
 *  - 气泡/树行/chip 三刀全部复用既有 handler（复制/重发/分叉/diff/重命名/
 *    删除/在系统中打开），新增动作只有 reveal/copyPath/copyLink 三件；
 *  - chip 在气泡内，自身 onContextMenu stopPropagation 防双开（rc-trigger
 *    只 preventDefault 不 stopPropagation）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const root = join(__dirname, '..')
const src = (p: string): string => readFileSync(join(root, p), 'utf8')

const CHANNELS = 'src/shared/ipc-channels.ts'
const HANDLER = 'src/main/ipc/app.handler.ts'
const PRELOAD = 'src/preload/index.ts'
const BRIDGE = 'src/shared/types/electron-bridge.ts'
const DISPATCHER = 'src/renderer/src/utils/editable-context-menu.ts'
const MAIN_TSX = 'src/renderer/src/main.tsx'
const MSG = 'src/renderer/src/components/chat/MessageGroup.tsx'
const TREE = 'src/renderer/src/components/workbench/WorkspaceTree.tsx'
const CHIP = 'src/renderer/src/components/chat/FileRefChip.tsx'

describe('输入框右键：渲染端调度 + 主进程弹原生编辑菜单', () => {
  it('IPC 通道、preload、bridge 类型三点式齐全', () => {
    expect(src(CHANNELS)).toContain("CONTEXT_MENU_EDIT: 'context-menu:edit'")
    const preload = src(PRELOAD)
    expect(preload).toContain('showContextMenuEdit')
    // fire-and-forget（send 不 invoke）：popup 无结果可等
    expect(preload).toContain(`ipcRenderer.send(IPC_CHANNELS.CONTEXT_MENU_EDIT)`)
    expect(src(BRIDGE)).toContain('showContextMenuEdit: () => void')
  })

  it('主进程只按 IPC 弹，绝不自动兜底 webContents context-menu', () => {
    const handler = src(HANDLER)
    expect(handler).toContain(`ipcMain.on(IPC_CHANNELS.CONTEXT_MENU_EDIT`)
    // 菜单与 menu.ts 的 Edit 子菜单同族：undo/redo/cut/copy/paste/selectAll
    for (const role of ["{ role: 'undo' }", "{ role: 'cut' }", "{ role: 'copy' }", "{ role: 'paste' }", "{ role: 'selectAll' }"]) {
      expect(handler).toContain(role)
    }
    expect(handler).toContain('menu.popup(')
    // 架构红线：webContents 'context-menu' 事件无视渲染端 preventDefault，
    // 自动弹会在转写有选中文本时右键自定义菜单面双开。
    const mainIndex = src('src/main/index.ts')
    expect(mainIndex).not.toMatch(/on\(['"]context-menu['"]/)
  })

  it('渲染端调度器：defaultPrevented 让路 + 可编辑元素门 + 先 focus 再发', () => {
    const d = src(DISPATCHER)
    expect(d).toContain('if (e.defaultPrevented) return')
    expect(d).toContain("target.closest(\n      'input, textarea, [contenteditable=\"true\"], [contenteditable=\"\"], [contenteditable=\"plaintext-only\"]',\n    )")
    expect(d).toContain('e.preventDefault()')
    expect(d).toContain('editable.focus()')
    expect(d).toContain('window.electronAPI.showContextMenuEdit()')
  })

  it('调度器是唯一调用点：main.tsx 安装一次，别处不得再挂 document contextmenu', () => {
    expect(src(MAIN_TSX)).toContain('installEditableContextMenu()')
    // 单调度者纪律：showContextMenuEdit 的调用只允许出现在调度器/preload/
    // bridge 三处；其余渲染端出现即重复通道。
    const callers: string[] = []
    const { execSync } = require('node:child_process') as typeof import('node:child_process')
    const out = execSync(
      `grep -rln 'showContextMenuEdit' ${join(root, 'src/renderer')} 2>/dev/null || true`,
    ).toString()
    for (const line of out.split('\n')) {
      if (line.trim()) callers.push(line.trim())
    }
    expect(callers).toHaveLength(1)
    expect(callers[0].endsWith('editable-context-menu.ts')).toBe(true)
  })
})

describe('消息气泡右键（MessageGroup）：动作全集右键化', () => {
  const msg = src(MSG)

  it('气泡包 contextMenu Dropdown，user/assistant 共用一个 menu 对象按角色分发', () => {
    expect(msg).toContain('<Dropdown menu={bubbleMenu} trigger={[\'contextMenu\']} disabled={!isUser && !assistantMenuOpen}>')
    expect(msg).toContain('const bubbleMenu: MenuProps = isUser')
  })

  it('assistant 菜单可见性与动作行同一条条件（actions + ask_user-only 排除）', () => {
    expect(msg).toContain("const assistantMenuOpen = !isUser && actions !== 'none' && !msg.contentBlocks.every((b) => b.type === 'tool_use' && (b as ToolUseBlock).name === 'ask_user')")
    // full 档独占的动作（收藏）按档位门控——viewOnly 宿主只有复制/下载
    expect(msg).toContain("...(actions === 'full'\n            ? [")
  })

  it('气泡右键菜单每一项都配图标，点赞入口已移除', () => {
    // 右键菜单与 ⋯ 溢出菜单共用同一批动作，每一项都带 icon
    for (const icon of [
      'icon: <CopyOutlined />',
      'icon: <ReloadOutlined />',
      'icon: <DownloadOutlined />',
      'icon: favorited ? <BookFilled /> : <BookOutlined />',
      'icon: extractingRoutine ? <LoadingOutlined /> : <ScheduleOutlined />',
      'icon: <BranchesOutlined />',
      'icon: <ApartmentOutlined />'
    ]) {
      expect(msg).toContain(icon)
    }
    // 收藏功能已恢复：菜单项、内联书钮与知识库写入调用都在
    expect(msg).toContain("key: 'favorite'")
    expect(msg).toContain('data-testid="knowledge-save"')
    expect(msg).toContain('knowledgeWriteFavorite')
    expect(msg).toContain('BookOutlined')
    expect(msg).toContain('BookFilled')
    // 点赞功能整体移除：无菜单项、无元数据写入、无点赞图标
    expect(msg).not.toContain("key: 'like'")
    expect(msg).not.toContain('chatView.like')
    expect(msg).not.toContain('chatView.liked')
    expect(msg).not.toContain('updateMessageMetadata')
    expect(msg).not.toContain('LikeFilled')
  })

  it('user 菜单三项与悬停工具条同源同参', () => {
    // 复制空文本禁用；重发带图片（与按钮同一句参数）；分叉走 persistedMsgId
    expect(msg).toContain("{ icon: <CopyOutlined />, key: 'copy', label: t('chatView.copy'), disabled: !messageText, onClick: () => { void handleCopy() } }")
    expect(msg).toContain('onClick: () => onResendUserMessage(messageText, userImagePaths.length > 0 ? userImagePaths : undefined)')
    // 落新树刀（worktree parity，2026-12-16）：分叉双项收敛进 forkMenuItems，
    // 三处菜单（⋯ 溢出 / user 右键 / assistant 右键）共用同一组
    expect(msg).toMatch(/forkMenuItems[\s\S]{0,700}key: 'fork',\s*\n?\s*label: t\('chatView\.forkFromHere'\),\s*\n?\s*onClick: \(\) => onForkFromMessage\(persistedMsgId\)/)
    expect(msg).toMatch(/key: 'fork-worktree',[\s\S]{0,300}onForkFromMessage\(persistedMsgId, \{ newWorktree: true \}\)/)
  })

  it('无正文早退与后台通知行不挂菜单（结构原样）', () => {
    // 两个早退分支都在菜单构造之前：后台通知行/无正文消息根本走不到 Dropdown
    expect(msg.indexOf('if (!hasDisplayableContent(msg)) return null')).toBeGreaterThan(-1)
    expect(msg.indexOf('data-background-notice')).toBeLessThan(msg.indexOf('const bubbleMenu'))
    expect(msg.indexOf('if (isBackgroundNotice)')).toBeLessThan(msg.indexOf('const bubbleMenu'))
  })
})

describe('文件树行右键（WorkspaceTree.TreeRow）：一处覆盖三棵树', () => {
  const tree = src(TREE)

  it('TreeRow 包 contextMenu Dropdown；titleRender 三棵树共用所以全覆盖', () => {
    expect(tree).toContain('<Dropdown menu={rowMenu} trigger={[\'contextMenu\']}>')
    expect(tree).toContain('<span className="pm-ws-row" data-ws-path={entry.path}>')
    // 三处 DirectoryTree 都走同一个 titleRender
    expect(tree.match(/titleRender=\{titleRender\}/g)?.length).toBe(3)
  })

  it('菜单 = 悬停四动作（diff 沿用 onDiff&&diffable 门）+ reveal/copyPath + 重命名/删除', () => {
    expect(tree).toContain("...(onDiff && diffable ? [{ key: 'diff', label: t('workspaceTree.diffRowTitle') }] : []),")
    expect(tree).toContain("{ key: 'openOs', label: t('workspaceTree.openOs') }")
    expect(tree).toContain("{ key: 'reveal', label: t('previewPane.openFileLocation') }")
    expect(tree).toContain("{ key: 'copyPath', label: t('previewPane.copyPath') }")
    expect(tree).toContain("{ key: 'rename', label: t('workspaceTree.rename') }")
    expect(tree).toContain("{ key: 'delete', label: t('workspaceTree.delete'), danger: true }")
  })

  it('reveal/copyPath 接线与可见失败纪律', () => {
    expect(tree).toContain('window.electronAPI.revealItem(entry.path).catch(')
    expect(tree).toContain('navigator.clipboard.writeText(entry.path).catch(')
    // reveal 失败要有 toast（stat 门在主进程，条目被删会 throw）
    expect(tree).toContain("message.error(err instanceof Error ? err.message : t('workspaceTree.openFailed'))")
  })
})

describe('文件/网页 chip 右键（FileRefChip）', () => {
  const chip = src(CHIP)

  it('两个 chip 都包 contextMenu Dropdown，且自身 stopPropagation 防气泡菜单双开', () => {
    expect(chip.match(/trigger=\{\['contextMenu'\]\}/g)?.length).toBe(2)
    expect(chip.match(/onContextMenu=\{\(e\) => e\.stopPropagation\(\)\}/g)?.length).toBe(2)
  })

  it('file chip：打开与单击同语义 + reveal/copyPath（措辞与页签右键同源）', () => {
    expect(chip).toContain("if (dataType === 'folder') openInOs(path)\n          else openInPreviewPane(path)")
    expect(chip).toContain("label: t('previewPane.openFileLocation')")
    expect(chip).toContain('window.electronAPI.revealItem(path).catch(')
    expect(chip).toContain('navigator.clipboard.writeText(path).catch(')
  })

  it('web chip：浏览器打开 + 复制链接', () => {
    expect(chip).toContain("{ key: 'open', label: t('fileChip.openInBrowser'), onClick: () => openUrl(url) }")
    expect(chip).toContain('navigator.clipboard.writeText(url).catch(')
  })

  it('复制失败可见（2026-12-12 纪律）：走 notifyFailure，不再静默吞', () => {
    expect(chip.match(/notifyFailure\(/g)?.length).toBe(3)
  })
})

describe('i18n：fileChip 命名空间两 locale 同形，复用键存在', () => {
  it('fileChip 在 zh/en 同键集', () => {
    expect(Object.keys(zhDict.fileChip).sort()).toEqual(Object.keys(enDict.fileChip).sort())
    expect(Object.keys(zhDict.fileChip).sort()).toEqual(['copyLink', 'open', 'openInBrowser'])
  })

  it('树/页签/chip 复用的 previewPane 两键在两 locale 都在', () => {
    for (const dict of [zhDict, enDict]) {
      expect(dict.previewPane.openFileLocation).toBeTruthy()
      expect(dict.previewPane.copyPath).toBeTruthy()
    }
  })
})
