// ── Immersive project-window shortcut interception (P0-5) ──
// before-input-event runs ahead of both the page and the application menu, so
// this is the only place that can turn ⌘W into "close active file tab" instead
// of Electron's window-close role. The mapped action rides SECONDARY_SHORTCUT to
// the renderer, which owns store state (tabs, drafts, modals).
import type { BrowserWindow } from 'electron'
import { IPC_CHANNELS } from '../shared/ipc-channels'
import { immersiveShortcutFromInput } from '../shared/immersive-shortcuts'

export function attachImmersiveShortcuts(win: BrowserWindow): void {
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    const action = immersiveShortcutFromInput(
      {
        key: input.key,
        meta: input.meta,
        control: input.control,
        alt: input.alt,
        shift: input.shift,
      },
      process.platform === 'darwin',
    )
    if (!action) return
    // Swallow the chord so Electron's menu role (⌘W close, ⌘S save page…)
    // and the renderer's DOM keydown cannot fire a second time.
    event.preventDefault()
    if (!win.isDestroyed()) {
      try {
        win.webContents.send(IPC_CHANNELS.SECONDARY_SHORTCUT, { action })
      } catch {
        /* window closing */
      }
    }
  })
}
