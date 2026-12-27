// ── Per-conversation session file-change ledger persistence (2026-12-22) ──
// The workspace tree's session-change marks (row/folder colouring, counts and
// per-file diff segments) live in the main-hosted AgentEngine's ledger. That
// ledger is memory-only, so an app restart created a fresh engine with an empty
// ledger while the preview diff still showed changes through its separate
// task-baseline files. Persist one JSON snapshot per conversation under
// ~/.pulsemind/session-file-changes/<sha256(sessionId)>.json and hydrate it
// when a session engine is created. Writes are serialized per session so a
// quick note→reset sequence cannot land out of order; empty snapshots remove
// the file. Best-effort: persistence must never gate the live `file_changes`
// event or session creation.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import * as path from 'node:path'
import type { SessionFileChange, SessionFileChangeKind } from '../../shared/agent-protocol'
import { SESSION_FILE_CHANGES_SCHEMA_VERSION, type SessionFileChangesSnapshot } from '../../shared/agent-session/file-changes'

interface StoredSessionFileChanges {
  version: number
  sessionId: string
  entries: SessionFileChange[]
  uncountable: string[]
  segments: Array<[string, string[]]>
  /** v2 (2026-12-27 回合分桶): the entries as of the last real user turn. */
  turnStart?: SessionFileChange[]
}

const queues = new Map<string, Promise<void>>()

function root(): string {
  // Resolve at call time so tests can set HOME before exercising the module.
  return path.join(homedir(), '.pulsemind', 'session-file-changes')
}

function hashId(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Absolute path of the persisted ledger file. Exported for wiring tests. */
export function sessionFileChangesFilePath(sessionId: string): string {
  return path.join(root(), `${hashId(sessionId)}.json`)
}

function isKind(value: unknown): value is SessionFileChangeKind {
  return value === 'created' || value === 'modified'
}

function parseSnapshot(value: unknown, expectedSessionId: string): SessionFileChangesSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (v.version !== SESSION_FILE_CHANGES_SCHEMA_VERSION) return null
  if (v.sessionId !== expectedSessionId) return null
  if (!Array.isArray(v.entries) || !Array.isArray(v.uncountable) || !Array.isArray(v.segments)) return null
  const entries: SessionFileChange[] = []
  for (const raw of v.entries) {
    if (!raw || typeof raw !== 'object') return null
    const e = raw as Record<string, unknown>
    if (typeof e.path !== 'string' || e.path === '' || !isKind(e.kind)) return null
    const entry: SessionFileChange = { path: e.path, kind: e.kind }
    if (e.added !== undefined || e.removed !== undefined) {
      if (typeof e.added !== 'number' || !Number.isFinite(e.added)) return null
      if (typeof e.removed !== 'number' || !Number.isFinite(e.removed)) return null
      entry.added = e.added
      entry.removed = e.removed
    }
    entries.push(entry)
  }
  const uncountable: string[] = []
  for (const p of v.uncountable) {
    if (typeof p !== 'string' || p === '') return null
    uncountable.push(p)
  }
  const segments: Array<[string, string[]]> = []
  for (const pair of v.segments) {
    if (!Array.isArray(pair) || pair.length !== 2) return null
    const [key, segs] = pair
    if (typeof key !== 'string' || key === '' || !Array.isArray(segs)) return null
    if (!segs.every((seg): seg is string => typeof seg === 'string')) return null
    segments.push([key, [...segs]])
  }
  // v2 turn baseline (2026-12-27 回合分桶): optional on disk — an absent field
  // hydrates as "baseline = entries" on the ledger side, so a v2 file written
  // by a build that predated the field still loads.
  let turnStart: SessionFileChange[] | undefined
  if (v.turnStart !== undefined) {
    if (!Array.isArray(v.turnStart)) return null
    turnStart = []
    for (const raw of v.turnStart) {
      if (!raw || typeof raw !== 'object') return null
      const e = raw as Record<string, unknown>
      if (typeof e.path !== 'string' || e.path === '' || !isKind(e.kind)) return null
      const entry: SessionFileChange = { path: e.path, kind: e.kind }
      if (e.added !== undefined || e.removed !== undefined) {
        if (typeof e.added !== 'number' || !Number.isFinite(e.added)) return null
        if (typeof e.removed !== 'number' || !Number.isFinite(e.removed)) return null
        entry.added = e.added
        entry.removed = e.removed
      }
      turnStart.push(entry)
    }
  }
  return { version: SESSION_FILE_CHANGES_SCHEMA_VERSION, entries, uncountable, segments, ...(turnStart ? { turnStart } : {}) }
}

function enqueue(sessionId: string, work: () => Promise<void>): Promise<void> {
  const prev = queues.get(sessionId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(work)
  queues.set(sessionId, next)
  return next.finally(() => {
    if (queues.get(sessionId) === next) queues.delete(sessionId)
  })
}

/** Persist a session's whole ledger snapshot. An empty ledger removes the file
 *  (session reset / all changes cleared). Never throws. */
export function saveSessionFileChanges(sessionId: string, snapshot: SessionFileChangesSnapshot | null | undefined): Promise<void> {
  const id = sessionId.trim()
  if (!id) return Promise.resolve()
  const payload: StoredSessionFileChanges | null = snapshot && snapshot.entries.length > 0
    ? {
        version: SESSION_FILE_CHANGES_SCHEMA_VERSION,
        sessionId: id,
        entries: snapshot.entries,
        uncountable: snapshot.uncountable,
        segments: snapshot.segments,
        // v2 (2026-12-27 回合分桶)：回合起点基线随快照走，重启后「只看本轮」
        // 才能接着用；缺席（旧调用方）落 undefined，读侧按缺省初始化。
        turnStart: snapshot.turnStart,
      }
    : null
  return enqueue(id, async () => {
    const dest = sessionFileChangesFilePath(id)
    try {
      if (!payload) {
        await rm(dest, { force: true })
        return
      }
      await mkdir(path.dirname(dest), { recursive: true })
      const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
      try {
        await writeFile(tmp, JSON.stringify(payload), 'utf-8')
        await rename(tmp, dest)
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => {})
        throw err
      }
    } catch (err) {
      console.warn('[session-file-changes] save skipped:', err instanceof Error ? err.message : err)
    }
  })
}

/** Read a conversation's persisted ledger snapshot, or null when absent,
 *  malformed, or for another session. Never throws. */
export async function loadSessionFileChanges(sessionId: string): Promise<SessionFileChangesSnapshot | null> {
  const id = sessionId.trim()
  if (!id) return null
  try {
    const text = await readFile(sessionFileChangesFilePath(id), 'utf-8')
    const parsed: unknown = JSON.parse(text)
    return parseSnapshot(parsed, id)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    console.warn('[session-file-changes] read skipped:', err instanceof Error ? err.message : err)
    return null
  }
}

/** Best-effort cleanup when a conversation is hard-deleted / purged. */
export function clearSessionFileChanges(sessionId: string): Promise<void> {
  const id = sessionId.trim()
  if (!id) return Promise.resolve()
  return enqueue(id, async () => {
    try {
      await rm(sessionFileChangesFilePath(id), { force: true })
    } catch (err) {
      console.warn('[session-file-changes] clear skipped:', err instanceof Error ? err.message : err)
    }
  })
}
