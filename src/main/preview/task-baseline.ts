// ── Per-conversation, per-turn file baselines (2026-12-22) ──
// Captured lazily at the FIRST mutation of a file inside a conversation's
// session sandbox (svcWriteFile / svcEditFile, under the path lock), BEFORE
// the write lands. Every later edit in the same turn leaves the baseline
// untouched — the preview diff accumulates that turn's changes against the
// state at the user's message. At the start of the next user turn the
// conversation's baselines are cleared, so the next turn rebases onto the
// accepted result of the previous round (resetConversationTaskBaselines).
//
// Storage is one immutable-until-reset JSON file per (conversation, canonical
// path) under ~/.pulsemind/preview-baselines/<sha256(conversationId)>/<sha256(path)>.json.
// Exclusive create (`flag: 'wx'`) makes the first-touch snapshot immutable
// within a turn even under concurrent writers; a turn reset removes the whole
// conversation directory, and cleanup is best-effort when a conversation is
// hard-deleted (soft delete keeps it for the 30-day undo window).

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { TaskBaseline } from '../../shared/preview/task-baseline'
import { TASK_BASELINE_SCHEMA_VERSION } from '../../shared/preview/task-baseline'
import { detectFileKind } from '../../shared/preview/file-kind'
import { capPreviewText } from '../../shared/preview/view-cap'

type StoredTaskBaseline = TaskBaseline & {
  version: number
  conversationId: string
  path: string
}

function baselinesRoot(): string {
  // Resolve at call time (not module load) so tests can point HOME at a
  // throwaway directory without re-importing this module.
  return path.join(homedir(), '.pulsemind', 'preview-baselines')
}

function hashId(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Expand `~` and collapse relative segments so the main-side capture path and
 *  the renderer's query path land on the same file key. */
export function canonicalTaskBaselinePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  const expanded =
    trimmed === '~'
      ? homedir()
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? path.join(homedir(), trimmed.slice(2))
        : trimmed
  return path.resolve(expanded)
}

/** Whether a path is one whose preview is text-diffable (markdown/text/html/csv). */
export function isTaskBaselineTextPath(rawPath: string): boolean {
  const kind = detectFileKind(rawPath)
  return kind === 'markdown' || kind === 'text' || kind === 'html' || kind === 'csv'
}

/** Absolute path of the persisted baseline file. Exported for wiring tests. */
export function taskBaselineFilePath(conversationId: string, rawPath: string): string {
  const canonical = canonicalTaskBaselinePath(rawPath)
  return path.join(baselinesRoot(), hashId(conversationId), `${hashId(canonical)}.json`)
}

function isStoredBaseline(value: unknown): value is StoredTaskBaseline {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (v.version !== TASK_BASELINE_SCHEMA_VERSION) return false
  if (typeof v.conversationId !== 'string' || typeof v.path !== 'string') return false
  if (v.kind === 'missing') return true
  if (v.kind === 'text') return typeof v.content === 'string'
  return false
}

/**
 * Capture the pre-mutation content for (conversationId, rawPath) if the
 * current turn has no baseline for it yet. First touch within a turn wins;
 * subsequent calls are a no-op until the next turn reset.
 *
 * Never throws — baseline capture is a preview-diff aid and must never break
 * a real file write. Non-text preview kinds are skipped (their previews are
 * rendered from bytes, not a text merge diff).
 */
export async function captureTaskBaseline(conversationId: string, rawPath: string): Promise<void> {
  const convId = conversationId.trim()
  if (!convId) return
  if (!isTaskBaselineTextPath(rawPath)) return
  const canonical = canonicalTaskBaselinePath(rawPath)
  const dest = taskBaselineFilePath(convId, canonical)
  try {
    // Fast path: already captured earlier in this turn. The snapshot must
    // stay immutable until the next turn reset, so even a read error on the
    // source file later does not replace it.
    try {
      await readFile(dest, 'utf-8')
      return
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }

    let baseline: TaskBaseline
    try {
      const content = await readFile(canonical, 'utf-8')
      baseline = { kind: 'text', content: capPreviewText(content).text }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') baseline = { kind: 'missing' }
      else throw err
    }

    const payload: StoredTaskBaseline = {
      version: TASK_BASELINE_SCHEMA_VERSION,
      conversationId: convId,
      path: canonical,
      ...baseline,
    }
    await mkdir(path.dirname(dest), { recursive: true })
    await writeFile(dest, JSON.stringify(payload), { encoding: 'utf-8', flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return
    console.warn('[task-baseline] capture skipped:', err instanceof Error ? err.message : err)
  }
}

/** Read the current turn's starting baseline for a file, or null when the
 *  agent has not touched it in the current turn. */
export async function getTaskBaseline(conversationId: string, rawPath: string): Promise<TaskBaseline | null> {
  const convId = conversationId.trim()
  if (!convId) return null
  const canonical = canonicalTaskBaselinePath(rawPath)
  try {
    const text = await readFile(taskBaselineFilePath(convId, canonical), 'utf-8')
    const parsed: unknown = JSON.parse(text)
    if (!isStoredBaseline(parsed)) return null
    if (parsed.path !== canonical) return null
    return parsed.kind === 'missing' ? { kind: 'missing' } : { kind: 'text', content: parsed.content }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.warn('[task-baseline] read skipped:', err instanceof Error ? err.message : err)
    return null
  }
}

async function removeConversationBaselineDir(conversationId: string, label: string): Promise<void> {
  const convId = conversationId.trim()
  if (!convId) return
  try {
    await rm(path.join(baselinesRoot(), hashId(convId)), { recursive: true, force: true })
  } catch (err) {
    console.warn(`[task-baseline] ${label} skipped:`, err instanceof Error ? err.message : err)
  }
}

/**
 * Start a fresh review round: drop the previous user turn's snapshots so the
 * next agent mutation captures the current disk state as the new baseline.
 * Awaited by session-manager before the turn's first model request, and paired
 * with the `preview_baseline_reset` session event that clears renderer caches.
 */
export async function resetConversationTaskBaselines(conversationId: string): Promise<void> {
  await removeConversationBaselineDir(conversationId, 'turn reset')
}

/** Best-effort cleanup when a conversation is hard-deleted / purged. */
export async function clearConversationTaskBaselines(conversationId: string): Promise<void> {
  await removeConversationBaselineDir(conversationId, 'clear')
}
