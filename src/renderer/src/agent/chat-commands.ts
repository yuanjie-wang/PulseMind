// ── Chat slash commands (renderer facade) ──
// The pure registry/parser/template engine lives in src/shared/chat-commands.ts
// so main (file loading) and the renderer (popup + send-path dispatch) read one
// source. This module re-exports it and adds the renderer-only loader that
// asks the main process for built-ins + user/project command files.

export * from '../../../shared/chat-commands'
import { BUILTIN_CHAT_COMMANDS, type ChatCommand } from '../../../shared/chat-commands'

export interface LoadChatCommandsContext {
  /** Conversation workspace (project dir / worktree / minted chat folder). */
  workspaceDir?: string
  /** Project binding when no workspace is resolved yet (welcome draft). */
  projectId?: string
}

/** Load the full command list (built-ins + ~/.pulsemind/commands + the
 *  workspace's .pulsemind/commands) through the main-process IPC. Any IPC
 *  failure falls back to the built-ins so `/init` `/compact` `/new` keep
 *  working offline / in tests. */
export async function loadChatCommands(ctx: LoadChatCommandsContext = {}): Promise<ChatCommand[]> {
  try {
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined
    if (!api?.listChatCommands) return [...BUILTIN_CHAT_COMMANDS]
    const list = await api.listChatCommands({
      workspaceDir: ctx.workspaceDir,
      projectId: ctx.projectId,
    })
    if (Array.isArray(list) && list.length > 0) return list
  } catch {
    /* IPC unavailable — built-ins remain usable */
  }
  return [...BUILTIN_CHAT_COMMANDS]
}
