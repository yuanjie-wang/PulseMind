// ── Chat slash command listing (built-ins + custom command files) ──
// The renderer asks for the merged registry for a workspace/project context:
//   built-ins < ~/.pulsemind/commands/<name>.md < <workspace>/.pulsemind/commands/<name>.md
// Project files are repository content; they only shape a prompt template.

import { ipcMain } from 'electron'
import { join } from 'node:path'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import { COMMANDS_DIR } from '../storage'
import { projectStore } from '../storage/project-store'
import { loadChatCommandsFromDirs } from '../services/chat-command-files'
import type { ChatCommand } from '../../shared/chat-commands'

export interface ChatCommandsListInput {
  workspaceDir?: string
  projectId?: string
}

async function resolveWorkspaceDir(input?: ChatCommandsListInput): Promise<string | undefined> {
  const direct = typeof input?.workspaceDir === 'string' ? input.workspaceDir.trim() : ''
  if (direct) return direct
  const projectId = typeof input?.projectId === 'string' ? input.projectId.trim() : ''
  if (!projectId) return undefined
  try {
    const project = await projectStore.get(projectId)
    return project?.workspaceDir
  } catch {
    return undefined
  }
}

export function registerChatCommandHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.CHAT_COMMANDS_LIST, async (_event, input?: ChatCommandsListInput): Promise<ChatCommand[]> => {
    const workspaceDir = await resolveWorkspaceDir(input)
    const projectDir = workspaceDir ? join(workspaceDir, '.pulsemind', 'commands') : undefined
    const loaded = await loadChatCommandsFromDirs({ userDir: COMMANDS_DIR, projectDir })
    if (loaded.warnings.length > 0) {
      console.warn('[chat-commands]', loaded.warnings.join('; '))
    }
    return loaded.commands
  })
}
