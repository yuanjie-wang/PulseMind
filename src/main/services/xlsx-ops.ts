// ── office_edit · xlsx service (PLAN-office-editing M5, T15) ──
// Same security sequence as docx-ops; the engine is the exceljs wrapper with
// precheck + read-back (L6). Backups share the docx backup directory (they
// are "office originals", the same restore story).

import { readFile, writeFile, rename } from 'node:fs'
import { basename, join, dirname } from 'node:path'
import { promisify } from 'node:util'
import { guardFsTarget } from '../sandbox/guard'
import { withPathLock } from '../sandbox/write-lock'
import { editXlsx, xlsxOutline, XlsxBatchError, scanXlsx } from '../xlsx/engine'
import { needsOOXMLPath, editXlsxOOXML } from '../xlsx/ooxml-edit'
import { resolveWritablePath } from './file-ops'
import { backupOfficeOriginal } from './office-backup'
import type { XlsxEditOutcome } from '../../shared/office/ops'
import { snapshotToWorkspace, generateOfficeDiff, buildChangeSummary } from './office-snapshot'
import { currentSessionSandbox } from '../sandbox/session-context'

const pReadFile = promisify(readFile)
const pWriteFile = promisify(writeFile)
const pRename = promisify(rename)

/** Same payload ceiling the docx engine enforces (docx/ops.ts MAX_OPS_CHARS). */
const MAX_OPS_CHARS = 120_000

export interface XlsxEditResult extends Partial<XlsxEditOutcome> {
  success: boolean
  error?: string
  backup?: string
  diff?: string
  changeSummary?: string
}

export async function svcEditXlsx(input: { filePath: string; ops: Array<Record<string, unknown>>; workspaceDir?: string; dryRun?: boolean }): Promise<XlsxEditResult> {
  try {
    // The ops payload cap the docx engine enforces internally (MAX_OPS_CHARS):
    // applied HERE so both the exceljs and the OOXML-direct path honor it (M4).
    if (JSON.stringify(input.ops ?? []).length > MAX_OPS_CHARS) {
      return { success: false, error: `ops payload too large (limit ${MAX_OPS_CHARS} chars)` }
    }
    const guard = await guardFsTarget(input.filePath, 'write')
    if (!guard.ok) return { success: false, error: guard.reason }
    const safePath = await resolveWritablePath(input.filePath)
    return await withPathLock(safePath, async (): Promise<XlsxEditResult> => {
      const original = await pReadFile(safePath)
      const useOOXML = needsOOXMLPath(original)
      // dry_run (2026-12-19): preview only — no backup, no snapshot, no write.
      const dryRun = input.dryRun === true

      if (useOOXML) {
        // OOXML direct-edit path: bypass exceljs for chart/drawing/theme workbooks
        const outlineOnly = input.ops.length === 1 && input.ops[0].op === 'inspect' && !input.ops[0].sheet
        if (outlineOnly) {
          // Simple outline from workbook.xml + sheet XML
          const result = await editXlsxOOXML(original, [{ op: 'inspect' }])
          return { success: true, results: [{ index: 0, op: 'inspect', ok: true, detail: '' }], outline: result.outline, warnings: [] }
        }
        const { backup, warning } = dryRun ? { backup: undefined, warning: undefined } : await backupOfficeOriginal(safePath)
        // P2.5: snapshot to conversation workspace .versions/ (renderer-driven
        // sessions carry their workspaceDir in the payload — see docx-ops, M7)
        if (!dryRun) {
          const sandbox = currentSessionSandbox()
          await snapshotToWorkspace(safePath, sandbox?.workspaceDir ?? input.workspaceDir)
        }
        let outcome: XlsxEditOutcome
        try {
          outcome = await editXlsxOOXML(original, input.ops)
        } catch (err) {
          if (err instanceof XlsxBatchError) {
            return { success: false, error: err.message, results: err.results, warnings: warning ? [warning] : [] }
          }
          return { success: false, error: err instanceof Error ? err.message : String(err), warnings: warning ? [warning] : [] }
        }
        // P2.5: generate diff and change summary
        let diff: string | undefined
        let changeSummary: string | undefined
        if (!dryRun) {
          const tmpPath = join(dirname(safePath), `.${basename(safePath)}.pm-tmp`)
          await pWriteFile(tmpPath, outcome.buffer)
          await pRename(tmpPath, safePath)
          if (backup) {
            diff = await generateOfficeDiff(backup, safePath)
            changeSummary = buildChangeSummary(outcome.results)
          }
        }
        return {
          ...outcome,
          success: true,
          warnings: warning ? [warning, ...outcome.warnings] : outcome.warnings,
          backup,
          diff,
          changeSummary,
          dryRun: dryRun || undefined,
        }
      }

      // ExcelJS path: standard workbooks without charts/drawings/themes
      const scan = scanXlsx(original)
      if (!scan.ok) return { success: false, error: scan.reason }

      const outlineOnly = input.ops.length === 1 && input.ops[0].op === 'inspect' && !input.ops[0].sheet
      if (outlineOnly) {
        return { success: true, results: [{ index: 0, op: 'inspect', ok: true, detail: '' }], outline: await xlsxOutline(original), warnings: [] }
      }

      const { backup, warning } = dryRun ? { backup: undefined, warning: undefined } : await backupOfficeOriginal(safePath)
      // P2.5: snapshot to conversation workspace .versions/ (see M7 above)
      if (!dryRun) {
        const sandbox2 = currentSessionSandbox()
        await snapshotToWorkspace(safePath, sandbox2?.workspaceDir ?? input.workspaceDir)
      }
      let outcome: XlsxEditOutcome
      try {
        outcome = await editXlsx(original, input.ops)
      } catch (err) {
        if (err instanceof XlsxBatchError) {
          return { success: false, error: err.message, results: err.results, warnings: warning ? [warning] : [] }
        }
        return { success: false, error: err instanceof Error ? err.message : String(err), warnings: warning ? [warning] : [] }
      }
      // P2.5: generate diff and change summary
      let diff: string | undefined
      let changeSummary: string | undefined
      if (!dryRun) {
        const tmpPath = join(dirname(safePath), `.${basename(safePath)}.pm-tmp`)
        await pWriteFile(tmpPath, outcome.buffer)
        await pRename(tmpPath, safePath)
        if (backup) {
          diff = await generateOfficeDiff(backup, safePath)
          changeSummary = buildChangeSummary(outcome.results)
        }
      }
      return {
        ...outcome,
        success: true,
        warnings: warning ? [warning, ...outcome.warnings] : outcome.warnings,
        backup,
        diff,
        changeSummary,
        dryRun: dryRun || undefined,
      }
    })
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'Unknown error' }
  }
}
