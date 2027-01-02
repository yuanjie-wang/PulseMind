/**
 * Thin IPC registration for file operations. All logic lives in
 * services/file-ops.ts so the main-process agent host (PLAN-0.3.5 M1.4) and
 * the IPC handlers share one implementation.
 */
import { ipcMain } from 'electron'
import { IPC_CHANNELS } from '../../shared/ipc-channels'
import {
  svcReadFile,
  svcReadFileBinary,
  svcWriteFile,
  svcEditFile,
  svcConvertToMarkdown,
  svcOcrImage,
  svcSaveBase64Image,
  svcSaveTextPaste,
  svcSavePasteImage,
  svcPrepareImageForModel,
  svcCopyFileToTmp,
  svcCopyFile,
  svcListDir,
  svcDeletePath,
  svcCreateDirectory,
  svcRenamePath,
  svcSearchWorkspace,
  svcReadFilePage,
  svcFindFiles,
  svcListDirectory,
} from '../services/file-ops'
import { registerPreviewNonce } from '../preview/nonce-registry'
import { getTaskBaseline } from '../preview/task-baseline'
import { measurePreviewFrame } from '../preview/frame-measure'
import { exportHtmlCardImage } from '../preview/html-card-capture'
import type {
  EditFileInput,
  EditFileResult,
  WriteFileInput,
  WriteFileResult,
  DirEntry,
  DeletePathResult,
  WorkspaceSearchInput,
  WorkspaceSearchResult,
  ReadPageInput,
  ReadPageResult,
  FindFilesInput,
  FindFilesResult,
  ListDirectoryInput,
  ListDirectoryResult,
} from '../services/file-ops'

export type { EditFileInput, EditFileResult, WriteFileInput, WriteFileResult }

/** File-local twin of knowledge.handler's helper: wraps a service call so the
 *  raw result (or its rejection) crosses IPC unchanged. The docx/xlsx/export
 *  handlers below had been referencing this name without any definition —
 *  resolving only through esbuild's shared bundle scope, which tsc rightly
 *  rejects per-file. */
function withRawResponse<R>(fn: (...args: any[]) => R | Promise<R>) {
  return async (_event: Electron.IpcMainInvokeEvent, ...args: any[]): Promise<R> => {
    try {
      return await fn(...args)
    } catch (e) {
      console.error('[IPC] file-ops error:', e)
      throw e
    }
  }
}

export function registerFileOpsHandlers(): void {
  // ── Save base64 image to ~/.pulsemind/tmp/screenshot/ ──────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_SAVE_BASE64_IMAGE, (_event, data: string) => svcSaveBase64Image(data))

  // ── Save an oversized text paste to ~/.pulsemind/tmp/paste/ ────────
  ipcMain.handle(IPC_CHANNELS.UTIL_SAVE_TEXT_PASTE, (_event, text: string) => svcSaveTextPaste(text))

  // ── 粘贴图片落盘（WYSIWYG md 编辑器）→ ~/.pulsemind/tmp/paste-image/ ──
  ipcMain.handle(IPC_CHANNELS.UTIL_SAVE_PASTE_IMAGE, (_event, data: string, ext: string) => svcSavePasteImage(data, ext))

  // ── Prepare an image for the model (PLAN-0.5.3 二): base64 + mediaType,
  //    resized/re-encoded when it exceeds the wire limits ──────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_PREPARE_IMAGE_FOR_MODEL, (_event, sourcePath: string) => svcPrepareImageForModel(sourcePath))

  // ── Copy file to ~/.pulsemind/tmp/screenshot/ ─────────────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_COPY_FILE_TO_TMP, (_event, sourcePath: string) => svcCopyFileToTmp(sourcePath))

  // ── Copy file for download (handles local-file:// + /.pulsemind/ resolution) ──
  ipcMain.handle(IPC_CHANNELS.UTIL_COPY_FILE, (_event, input: { sourceUrl?: string; destination: string }): Promise<{ success: boolean; error?: string }> =>
    svcCopyFile(input),
  )

  // ── Read file ────────────────────────────────────────────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_READ_FILE, (_event, filePath: string) => svcReadFile(filePath))

  // ── Task-start preview baseline (2026-12-22) ─────────────────────
  ipcMain.handle(IPC_CHANNELS.PREVIEW_GET_TASK_BASELINE, (_event, conversationId: string, filePath: string) =>
    getTaskBaseline(conversationId, filePath),
  )

  // ── Read file as base64 (binary formats the renderer decodes itself) ──
  ipcMain.handle(IPC_CHANNELS.UTIL_READ_FILE_BINARY, (_event, filePath: string) => svcReadFileBinary(filePath))

  // ── List one directory level (workbench 工作区 file tree) ────────
  ipcMain.handle(IPC_CHANNELS.UTIL_LIST_DIR, (_event, dirPath: string): Promise<{ entries: DirEntry[] } | null> => svcListDir(dirPath))

  // ── Delete one entry (workbench 工作区 tree hover 删除) ───────────
  ipcMain.handle(IPC_CHANNELS.UTIL_DELETE_PATH, (_event, target: string): Promise<DeletePathResult> => svcDeletePath(target))

  // ── Create a directory (workbench tree 新建文件夹, PLAN-project-ide 刀三) ──
  ipcMain.handle(IPC_CHANNELS.UTIL_CREATE_DIR, (_event, dirPath: string): Promise<DeletePathResult> => svcCreateDirectory(dirPath))

  // ── Rename one entry (workbench tree hover 重命名) ────────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_RENAME_PATH, (_event, oldPath: string, newName: string): Promise<DeletePathResult> => svcRenamePath(oldPath, newName))

  // ── Workspace content search (workbench tree 内容搜索, 刀二): read-only ──
  ipcMain.handle(IPC_CHANNELS.UTIL_SEARCH_WORKSPACE, (_event, input: WorkspaceSearchInput): Promise<WorkspaceSearchResult> => svcSearchWorkspace(input))

  // ── Paged text read (agent read 去 shell 化, 2026-11-29): read-only ──
  ipcMain.handle(IPC_CHANNELS.UTIL_READ_FILE_PAGE, (_event, input: ReadPageInput): Promise<ReadPageResult> => svcReadFilePage(input))

  // ── File-name search (agent find 去 shell 化, 2026-11-29): read-only ──
  ipcMain.handle(IPC_CHANNELS.UTIL_FIND_FILES, (_event, input: FindFilesInput): Promise<FindFilesResult> => svcFindFiles(input))

  // ── Native directory listing (agent list_dir 去 shell 化, 2026-12-01) ──
  ipcMain.handle(IPC_CHANNELS.UTIL_LIST_DIRECTORY, (_event, input: ListDirectoryInput): Promise<ListDirectoryResult> => svcListDirectory(input))

  ipcMain.handle(IPC_CHANNELS.UTIL_EDIT_FILE, (_event, input: EditFileInput): Promise<EditFileResult> => svcEditFile(input))

  // ── Convert file to markdown via markitdown (cached in tmp/read-cache) ──
  ipcMain.handle(IPC_CHANNELS.UTIL_CONVERT_TO_MARKDOWN, (_event, filePath: string) => svcConvertToMarkdown(filePath))
  ipcMain.handle(IPC_CHANNELS.UTIL_OCR_IMAGE, (_event, filePath: string) => svcOcrImage(filePath))

  // ── Element-edit preview nonce (M10): per-mount secret for the served
  //    picker copy — kept in a main-process registry, never in the frame URL ──
  ipcMain.handle(IPC_CHANNELS.UTIL_REGISTER_PREVIEW_NONCE, (_event, input: { filePath: string; nonce: string }) => {
    registerPreviewNonce(input.filePath, input.nonce)
  })

  // ── Preview-frame measurement (sandboxed iframe size, optionally
  //    re-centered) — the real logic lives in main/preview/frame-measure.ts ──
  ipcMain.handle(IPC_CHANNELS.UTIL_MEASURE_PREVIEW_FRAME, (event, frameName: string, centerX?: boolean) =>
    measurePreviewFrame(event.sender, String(frameName), centerX === true),
  )

  // ── HTML artifact card → JPEG export (hidden-window offscreen render) —
  //    the real logic lives in main/preview/html-card-capture.ts ──
  ipcMain.handle(
    IPC_CHANNELS.UTIL_EXPORT_HTML_CARD_IMAGE,
    (_event, input: { htmlPath: string; destination: string; width?: number }) => exportHtmlCardImage(input),
  )

  // ── Write file (direct IPC, bypasses shell heredoc) ──────────────
  ipcMain.handle(IPC_CHANNELS.UTIL_WRITE_FILE, (_event, input: WriteFileInput): Promise<WriteFileResult> => svcWriteFile(input))
  ipcMain.handle(
    IPC_CHANNELS.UTIL_EDIT_DOCX,
    withRawResponse(async (input: { filePath: string; ops: unknown[]; workspaceDir?: string; dryRun?: boolean }) => {
      const { svcEditDocx } = await import('../services/docx-ops')
      return svcEditDocx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean })
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_EDIT_PPTX,
    withRawResponse(async (input: { filePath: string; ops: unknown[]; workspaceDir?: string; dryRun?: boolean }) => {
      const { svcEditPptx } = await import('../services/pptx-ops')
      return svcEditPptx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean })
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_EDIT_XLSX,
    withRawResponse(async (input: { filePath: string; ops: unknown[]; workspaceDir?: string; dryRun?: boolean }) => {
      const { svcEditXlsx } = await import('../services/xlsx-ops')
      return svcEditXlsx(input as { filePath: string; ops: never[]; workspaceDir?: string; dryRun?: boolean })
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_INSPECT_OFFICE,
    withRawResponse(async (input: { filePath: string }) => {
      const { svcInspectOffice } = await import('../services/office-inspect')
      return svcInspectOffice(input)
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_READ_OFFICE,
    withRawResponse(async (input: import('../../shared/office/ops').OfficeReadInput) => {
      const { svcReadOffice } = await import('../services/office-read')
      return svcReadOffice(input)
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_SEARCH_OFFICE,
    withRawResponse(async (input: import('../../shared/office/ops').OfficeSearchInput) => {
      const { svcSearchOffice } = await import('../services/office-search')
      return svcSearchOffice(input)
    }),
  )
  ipcMain.handle(
    IPC_CHANNELS.UTIL_EXPORT_DOCUMENT,
    withRawResponse(async (input: import('../services/office-export').ExportDocumentInput) => {
      const { svcExportDocument } = await import('../services/office-export')
      return svcExportDocument(input)
    }),
  )
}
