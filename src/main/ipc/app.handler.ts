import { ipcMain, shell, BrowserWindow, Menu } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import { platform, release, arch } from 'node:os'
import { stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { DATA_DIR, SKILLS_DIR, WORKSPACE_DIR, SETTINGS_PATH, KNOWLEDGE_DIR, TOOLS_DIR } from '../storage'
import { getBundledRipgrepPath, getPlatformName } from '../services/platform-info'
import { safeExternalUrl, safeOpenPath, safeRevealPath } from '../utils/external-url'
import { setTitleBarMaskAlpha } from '../window-chrome'
import { logMain } from '../main-log'
import { mainErrorMessage } from '../i18n'

export interface PlatformInfo {
  platform: string
  platformName: string
  release: string
  arch: string
  ripgrepPath: string | null
}

export interface DataPaths {
  dataDir: string
  skillsDir: string
  workspaceDir: string
  settingsPath: string
  knowledgeDir: string
  /** User tools (tool studio), PLAN-0.4.0 M5. */
  toolsDir: string
}


// ── Sleep/resume ack tracking ───────────────────────────────────────
// The renderer acknowledges resume so the main process can avoid a full reload.
let resumeAckReceived = false
let resumeFallbackTimer: ReturnType<typeof setTimeout> | null = null

// ── Renderer crash/reload conversation restoration ───────────────────
// Tracks the last active conversation per webContents. Normal launches return
// null; `render-process-gone` crash reloads and main-frame re-navigations
// (HMR full reload / manual refresh) arm the same one-shot target so the
// rebuilt renderer re-attaches to the running session instead of landing back
// on the welcome screen.
const activeConversationByWc = new Map<number, string>()
const pendingCrashRestoreByWc = new Map<number, string>()

export function recordActiveConversation(wcId: number, conversationId: string | null): void {
  if (conversationId && conversationId.trim()) {
    activeConversationByWc.set(wcId, conversationId.trim())
  } else {
    activeConversationByWc.delete(wcId)
  }
}

export function armCrashRecovery(wcId: number): string | null {
  const convId = activeConversationByWc.get(wcId) ?? null
  if (convId) pendingCrashRestoreByWc.set(wcId, convId)
  return convId
}

export function consumeCrashRecovery(wcId: number): string | null {
  const convId = pendingCrashRestoreByWc.get(wcId) ?? null
  if (convId !== null) pendingCrashRestoreByWc.delete(wcId)
  return convId
}

export function clearCrashRecoveryState(wcId: number): void {
  activeConversationByWc.delete(wcId)
  pendingCrashRestoreByWc.delete(wcId)
}

ipcMain.on(IPC_CHANNELS.APP_SYSTEM_RESUMED_ACK, () => {
  resumeAckReceived = true
  if (resumeFallbackTimer) {
    clearTimeout(resumeFallbackTimer)
    resumeFallbackTimer = null
  }
})

/**
 * Send a resume notification to the renderer and wait for its ack.
 * If the renderer doesn't ack within `timeoutMs`, the `fallback` callback runs.
 */
export function notifyResume(win: BrowserWindow, timeoutMs: number, fallback: () => void): void {
  resumeAckReceived = false
  win.webContents.send(IPC_CHANNELS.APP_SYSTEM_RESUMED)
  resumeFallbackTimer = setTimeout(() => {
    if (!resumeAckReceived) {
      console.warn('[Power] Renderer did not ack resume — running fallback')
      fallback()
    }
    resumeFallbackTimer = null
  }, timeoutMs)
}

export function registerAppHandlers(): void {
  // Durable diagnostic sink. Bound the line main-side: the renderer is not a
  // trusted size source, and main.log is append-only with no rotation of its
  // own. `logMain` is a no-op outside Electron, so vitest never writes here.
  ipcMain.on(IPC_CHANNELS.APP_LOG_DIAGNOSTIC, (_event, source: unknown, message: unknown) => {
    const tag = typeof source === 'string' ? source.replace(/[\r\n]/g, ' ').slice(0, 64) : 'renderer'
    const line = typeof message === 'string' ? message.replace(/[\r\n]/g, ' ').slice(0, 512) : ''
    if (line) logMain('INFO', tag, line)
  })

  ipcMain.on(IPC_CHANNELS.APP_SET_ACTIVE_CONVERSATION, (event, convId: unknown) => {
    const wc = event.sender
    const id = typeof convId === 'string' && convId.trim() ? convId.trim() : null
    if (!activeConversationByWc.has(wc.id) && id) {
      wc.once('destroyed', () => clearCrashRecoveryState(wc.id))
    }
    recordActiveConversation(wc.id, id)
  })

  ipcMain.handle(IPC_CHANNELS.APP_CONSUME_CRASH_RECOVERY, (event): string | null => {
    return consumeCrashRecovery(event.sender.id)
  })

  // The renderer's mask watcher reports the combined alpha of the full-window
  // masks currently open (fire-and-forget — a visual state has no reply). The
  // blend itself lives in window-chrome (theme × alpha → overlay colours), so
  // a theme save racing a modal open still repaints both halves correctly.
  ipcMain.on(IPC_CHANNELS.WINDOW_SET_TITLE_BAR_MASK, (event, alpha: number) => {
    setTitleBarMaskAlpha(alpha, BrowserWindow.fromWebContents(event.sender))
  })

  ipcMain.handle(IPC_CHANNELS.APP_GET_PLATFORM_INFO, async (): Promise<PlatformInfo> => {
    const p = platform()
    const info: PlatformInfo = {
      platform: p,
      platformName: getPlatformName(p),
      release: release(),
      arch: arch(),
      ripgrepPath: getBundledRipgrepPath()
    }
    // Validate the ripgrep binary: if it can't execute (e.g. arch mismatch on ARM64 Windows),
    // fall back to PATH or built-in alternatives.
    if (info.ripgrepPath) {
      try {
        await new Promise<void>((resolve, reject) => {
          execFile(info.ripgrepPath!, ['--version'], { timeout: 5000 }, (err) => {
            if (err) reject(err)
            else resolve()
          })
        })
      } catch {
        info.ripgrepPath = null
      }
    }
    return info
  })

  ipcMain.handle(IPC_CHANNELS.APP_GET_DATA_PATHS, async (): Promise<DataPaths> => {
    return {
      dataDir: DATA_DIR,
      skillsDir: SKILLS_DIR,
      workspaceDir: WORKSPACE_DIR,
      toolsDir: TOOLS_DIR,
      settingsPath: SETTINGS_PATH,
      knowledgeDir: KNOWLEDGE_DIR
    }
  })

  ipcMain.handle(IPC_CHANNELS.SHELL_OPEN_FOLDER, async (_event, folderPath: string): Promise<void> => {
    // 与同文件 SHELL_OPEN_EXTERNAL 同门（full_20261011 M8-F4）：openPath 会把
    // .app/.command/.exe/.lnk 交给系统启动器——「在系统中打开」按钮的路径来自
    // 模型输出，一次点击 = 任意代码执行。可执行扩展名黑名单拒绝；不做
    // dataDir 包含判定（这些按钮也要打开用户自选的任意位置附件）。
    const safe = safeOpenPath(folderPath)
    if (!safe) throw new Error(`blocked openPath (executable or malformed path): ${String(folderPath).slice(0, 120)}`)
    // openPath resolves '' on success and with an error DESCRIPTION on failure —
    // dropping the string turned every failed open (missing dir, permission) into
    // a silent no-op; the renderer's catch has a toast waiting for it.
    const failure = await shell.openPath(safe)
    if (failure) throw new Error(failure)
  })

  ipcMain.handle(IPC_CHANNELS.SHELL_REVEAL_ITEM, async (_event, itemPath: string): Promise<void> => {
    // 「打开所在文件夹」(预览 ⋯ 菜单)：showItemInFolder 在文件管理器里定位
    // 该项、绝不启动它，因此不走 openPath 那条可执行扩展名黑名单（reveal
    // 一个 .app 只是让 Finder 选中它），只保留 safeRevealPath 的形态校验。
    // stat 门承重：showItemInFolder 对缺失路径是全平台静默 no-op（macOS
    // NSWorkspace.selectFile 返回 false 且无人消费）——点击一个已被删除的
    // 文件必须给出可行动报错，而不是什么都不发生（与上面 openPath 的同一
    // 条纪律：静默失败 = 用户以为点了没按到）。
    const safe = safeRevealPath(itemPath)
    if (!safe) throw new Error(`blocked revealItem (malformed path): ${String(itemPath).slice(0, 120)}`)
    try {
      await stat(safe)
    } catch {
      throw new Error(await mainErrorMessage('fileMissing', { path: safe }))
    }
    shell.showItemInFolder(safe)
  })

  ipcMain.handle(IPC_CHANNELS.SHELL_OPEN_EXTERNAL, async (_event, url: string): Promise<void> => {
    // Scheme-gated (review 2026-09-25 P0-2) — see utils/external-url.ts.
    const safe = safeExternalUrl(url, DATA_DIR)
    if (!safe) throw new Error(`blocked external URL (scheme not allowed): ${String(url).slice(0, 120)}`)
    await shell.openExternal(safe)
  })

  ipcMain.on(IPC_CHANNELS.CONTEXT_MENU_EDIT, (event, options?: { askText?: string; askLabel?: string }) => {
    // 输入框右键的原生编辑菜单（剪切/复制/粘贴/全选）：Electron 对可编辑
    // 元素右键默认什么都不弹，⌘C/⌘V 走应用菜单的 Edit roles 可用、右键
    // 一直是死的。渲染端 installEditableContextMenu 是唯一调度者（右键落在
    // 可编辑元素才发这条 IPC，发之前已 focus 目标——roles 作用于焦点元素）；
    // 这里只负责弹。绝不挂 webContents 'context-menu' 自动弹出：该事件无视
    // 渲染端的 preventDefault，转写里有选中文本时右键会话行/页签会与 antd
    // 自定义菜单双开。菜单模板与 menu.ts 的 Edit 子菜单同族；popup 缺省在
    // 光标处弹出。
    //
    // 工作区代码选区（2027-01-01）：调用方带 askText 时菜单顶部多一项
    // 「提问」（标签由渲染端按当前 locale 传入，主进程不读翻译源）；点击
    // 后把选中的代码原文送回同一 webContents 的渲染端（EDIT_ASK）。
    const askText = typeof options?.askText === 'string' ? options.askText : ''
    const askLabel =
      typeof options?.askLabel === 'string' && options.askLabel.trim()
        ? options.askLabel
        : 'Ask'
    const template: Electron.MenuItemConstructorOptions[] = askText.trim()
      ? [
          {
            label: askLabel,
            click: () => {
              if (!event.sender.isDestroyed()) {
                event.sender.send(IPC_CHANNELS.CONTEXT_MENU_EDIT_ASK, askText)
              }
            }
          },
          { type: 'separator' }
        ]
      : []
    template.push(
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' }
    )
    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: BrowserWindow.fromWebContents(event.sender) ?? undefined })
  })

  ipcMain.handle(IPC_CHANNELS.FILE_STAT, async (_event, filePath: string): Promise<{ size: number; birthtime: string; mtime: string; isDirectory: boolean } | null> => {
    try {
      const s = await stat(filePath)
      return { size: s.size, birthtime: s.birthtime.toISOString(), mtime: s.mtime.toISOString(), isDirectory: s.isDirectory() }
    } catch { return null }
  })
}
