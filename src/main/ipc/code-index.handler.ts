// ── 代码符号索引 IPC（2026-12-31 第一刀；第二刀加 graph 六通道）──
// ensure（触发扫描，限时等待）/ status / outline / definition / references /
// graph（callers/callees/hierarchy）。全部逻辑在 src/main/code-index/service.ts。

import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import type { CodeGraphInput } from '../../shared/types/code-graph'
import { ensureCodeIndex, findDefinition, findReferences, formatDocument, getCodeActions, getCodeIndexStatus, getCompletionInfo, getCompletions, getDiagnostics, getHover, getOutline, queryCodeGraph, renameSymbol } from '../code-index/service'
import { svcApplyTextEdits } from '../code-index/apply-edits'

export function registerCodeIndexHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_ENSURE, (_event, root: string, waitMs?: number) =>
    ensureCodeIndex(root, typeof waitMs === 'number' ? waitMs : undefined),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_STATUS, (_event, root: string) => getCodeIndexStatus(root))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_OUTLINE, (_event, root: string, path: string) => getOutline(root, path))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_DEFINITION, (_event, root: string, path: string, line: number, col: number) => findDefinition(root, path, line, col))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_REFERENCES, (_event, root: string, path: string, line: number, col: number) => findReferences(root, path, line, col))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_GRAPH, (_event, root: string, input: CodeGraphInput) =>
    queryCodeGraph(root, input),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_HOVER, (_event, root: string, path: string, line: number, col: number) => getHover(root, path, line, col))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_COMPLETE, (_event, root: string, path: string, line: number, col: number, text?: string) =>
    getCompletions(root, path, line, col, text),
  )

  ipcMain.handle(
    IPC_CHANNELS.CODE_INDEX_COMPLETION_INFO,
    (_event, root: string, path: string, line: number, col: number, name: string, text?: string, source?: string, data?: unknown) =>
      getCompletionInfo(root, path, line, col, name, text, source, data),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_DIAGNOSTICS, (_event, root: string, path: string, text?: string) => getDiagnostics(root, path, text))

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_FORMAT, (_event, root: string, path: string, text?: string, formatOpts?: import('../../shared/types/code-index').CodeFormatOptions) =>
    formatDocument(root, path, text, formatOpts),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_RENAME, (_event, root: string, path: string, line: number, col: number, newName: string, text?: string) =>
    renameSymbol(root, path, line, col, newName, text),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_CODE_ACTIONS, (_event, root: string, path: string, line: number, col: number, text?: string) =>
    getCodeActions(root, path, line, col, text),
  )

  ipcMain.handle(IPC_CHANNELS.CODE_INDEX_APPLY_EDITS, (_event, root: string, files: import('../../shared/types/code-index').TextEditFile[]) =>
    svcApplyTextEdits(root, files),
  )
}
