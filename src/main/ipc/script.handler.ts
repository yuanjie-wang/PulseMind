import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import { runScript, type ScriptRunPayload } from '../script/service'

export function registerScriptHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.SCRIPT_RUN_CODE, (_event, payload: ScriptRunPayload) => runScript(payload))
}
