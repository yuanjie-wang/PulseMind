// ── Immersive project-window shortcut layer (P0-5) ──
// Pure key-chord → action mapping shared by the main-process
// before-input-event interception (which owns ⌘W so it closes the active TAB
// instead of the window) and the renderer's DOM keydown fallback. No Electron
// or DOM imports.

export type ImmersiveShortcutAction =
  | 'save'
  | 'saveAll'
  | 'quickOpen'
  | 'workspaceSearch'
  | 'toggleTree'
  | 'closeTab'
  | 'reopenClosedTab'
  | 'nextTab'
  | 'prevTab'

export interface ImmersiveKeyInput {
  key: string
  meta?: boolean
  control?: boolean
  alt?: boolean
  shift?: boolean
}

/** Map a raw key event to an immersive editor action. `isMac` decides whether
 *  Cmd (meta) or Ctrl is the primary modifier; Ctrl+Tab (all platforms) and
 *  Cmd/Ctrl+Alt+Left/Right switch file tabs. No Shift-less Ctrl+letter combos
 *  beyond the explicit table are swallowed, so ordinary typing and the
 *  app-level shortcuts keep working. */
export function immersiveShortcutFromInput(
  input: ImmersiveKeyInput,
  isMac: boolean,
): ImmersiveShortcutAction | null {
  const key = String(input.key ?? '').toLowerCase()
  if (!key) return null
  // Ctrl+Tab / Ctrl+Shift+Tab are cross-platform tab-switch chords.
  if (input.control && !input.meta && !input.alt && key === 'tab') {
    return input.shift ? 'prevTab' : 'nextTab'
  }
  const mod = isMac ? !!input.meta : !!input.control
  if (!mod) return null
  if (input.alt && !input.shift) {
    if (key === 'arrowleft') return 'prevTab'
    if (key === 'arrowright') return 'nextTab'
    return null
  }
  if (input.alt) return null
  if (input.shift) {
    if (key === 's') return 'saveAll'
    if (key === 'f') return 'workspaceSearch'
    if (key === 't') return 'reopenClosedTab'
    return null
  }
  if (key === 's') return 'save'
  if (key === 'p') return 'quickOpen'
  if (key === 'b') return 'toggleTree'
  if (key === 'w') return 'closeTab'
  return null
}

/** DOM KeyboardEvent → input shape, with a small platform heuristic for the
 *  primary modifier (preload does not expose process.platform). */
export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
  const probe = platform ?? navigator.platform ?? navigator.userAgent ?? ''
  return /mac/i.test(probe)
}
