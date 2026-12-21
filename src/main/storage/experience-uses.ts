/**
 * 经验流水表 `experience_uses` 的读写层（2026-11-12 经验 SKILL 化 / n9）。
 *
 * 经验的**正文与静态元数据**（title / description / aliases / maturity）真源是磁盘
 * `~/.pulsemind/experience/<id>/EXPERIENCE.md`；这里只承接**流水**：用了几次、何时用、
 * 重现几次、采没采纳、退没退役、被谁取代。
 *
 * 行是惰性创建的：磁盘上有目录、表里没行，等价于「全新经验，计数全零」，
 * 而不是「数据丢失」——所以所有读函数都必须容忍缺失，只有写函数才建行。
 */
import { getDb } from './database'
import { RECURRENCE_NOTE_MAX } from '../../shared/memory-pages'

export interface ExperienceUsesRow {
  id: string
  useCount: number
  recurrence: number
  lastUsedAt: string | null
  lastReinforcedAt: string | null
  sopAttempts: number
  sopLastAttemptAt: string | null
  supersededBy: string | null
  retiredAt: string | null
  retireReason: string | null
  sourceConversationId: string | null
  enabled: boolean
  /** 重现说明（一行一条，最新在前，FIFO ≤ RECURRENCE_NOTE_MAX）；旧版写进正文
   *  「## 重现记录」节的叙述挪到这里，正文不再随重现次数增长。 */
  recurrenceNotes: string[]
  /** 经验拉取后的用户反馈（2026-12-21）：有用/没用计数，只增不减。 */
  usefulCount: number
  uselessCount: number
  lastFeedbackAt: string | null
  createdAt: string
  updatedAt: string
}

interface RawRow {
  id: string
  use_count: number
  recurrence: number
  last_used_at: string | null
  last_reinforced_at: string | null
  sop_attempts: number
  sop_last_attempt_at: string | null
  superseded_by: string | null
  retired_at: string | null
  retired_reason: string | null
  source_conversation_id: string | null
  enabled: number
  recurrence_notes: string | null
  useful_count: number
  useless_count: number
  last_feedback_at: string | null
  created_at: string
  updated_at: string
}

function parseRecurrenceNotes(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

/** 追加一行重现说明到流水侧 JSON 数组：最新在前，FIFO 截到上限。 */
function appendRecurrenceLedgerNote(raw: string | null | undefined, note: string, dateStamp: string): string {
  const line = `- ${dateStamp} ${note.trim()}`
  const next = [line, ...parseRecurrenceNotes(raw)].slice(0, RECURRENCE_NOTE_MAX)
  return JSON.stringify(next)
}

function toRow(r: RawRow): ExperienceUsesRow {
  return {
    id: r.id,
    useCount: r.use_count ?? 0,
    recurrence: r.recurrence ?? 0,
    lastUsedAt: r.last_used_at ?? null,
    lastReinforcedAt: r.last_reinforced_at ?? null,
    sopAttempts: r.sop_attempts ?? 0,
    sopLastAttemptAt: r.sop_last_attempt_at ?? null,
    supersededBy: r.superseded_by ?? null,
    retiredAt: r.retired_at ?? null,
    retireReason: r.retired_reason ?? null,
    sourceConversationId: r.source_conversation_id ?? null,
    enabled: r.enabled !== 0,
    recurrenceNotes: parseRecurrenceNotes(r.recurrence_notes),
    usefulCount: r.useful_count ?? 0,
    uselessCount: r.useless_count ?? 0,
    lastFeedbackAt: r.last_feedback_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export function getExperienceUses(id: string): ExperienceUsesRow | null {
  const row = getDb().prepare('SELECT * FROM experience_uses WHERE id = ?').get(id) as RawRow | undefined
  return row ? toRow(row) : null
}

/** 惰性建行：磁盘上新增一条经验时调用。已存在则只刷新流水里随正文走的字段。
 *  enabled 只在**显式传入**时才覆盖既有行——所有 ensure 调用方（update/alias/
 *  reinforce/supersede-join）都不传，缺省值若参与 ON CONFLICT 会把用户停用的
 *  经验打回启用（2026-11-12 review 实锤）：ensure 是「随正文走」的刷新，不是开关。 */
export function ensureExperienceUses(
  id: string,
  opts: { sourceConversationId?: string | null; enabled?: boolean; createdAt?: string; updatedAt?: string } = {},
): void {
  const now = opts.updatedAt ?? new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, use_count, recurrence, last_used_at, last_reinforced_at,
        sop_attempts, sop_last_attempt_at, superseded_by, retired_at, retired_reason,
        source_conversation_id, enabled, created_at, updated_at)
       VALUES (?, 0, 0, NULL, NULL, 0, NULL, NULL, NULL, NULL, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         source_conversation_id = COALESCE(excluded.source_conversation_id, experience_uses.source_conversation_id),
         enabled                = COALESCE(?, experience_uses.enabled),
         updated_at             = excluded.updated_at`,
    )
    .run(
      id,
      opts.sourceConversationId ?? null,
      opts.enabled === false ? 0 : 1,
      opts.createdAt ?? now,
      now,
      opts.enabled === undefined ? null : opts.enabled ? 1 : 0,
    )
}

/** pick_skill 选中记账（对应旧 touchMemoryPage）。 */
export function touchExperienceUse(id: string): void {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, use_count, last_used_at, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET use_count = use_count + 1, last_used_at = excluded.last_used_at, updated_at = excluded.updated_at`,
    )
    .run(id, now, now, now)
}

/** 重现记账（对应 reinforce：recurrence +1、last_reinforced_at；note 落流水不进正文）。 */
export function bumpExperienceRecurrence(id: string, note?: string, dateStamp?: string): void {
  const now = new Date().toISOString()
  const cleaned = (note ?? '').trim()
  let nextNotes: string | null = null
  if (cleaned) {
    const row = getDb().prepare('SELECT recurrence_notes FROM experience_uses WHERE id = ?').get(id) as
      | { recurrence_notes?: string | null }
      | undefined
    nextNotes = appendRecurrenceLedgerNote(row?.recurrence_notes, cleaned, dateStamp ?? now.slice(0, 10))
  }
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, recurrence, last_reinforced_at, recurrence_notes, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         recurrence = recurrence + 1,
         last_reinforced_at = excluded.last_reinforced_at,
         recurrence_notes = COALESCE(excluded.recurrence_notes, experience_uses.recurrence_notes),
         updated_at = excluded.updated_at`,
    )
    .run(id, now, nextNotes, now, now)
}

/** 经验拉取后的用户反馈（有用/没用）：只记流水，不动 updated_at（反馈不是内容修订）。 */
export function recordExperienceFeedback(id: string, useful: boolean): void {
  const now = new Date().toISOString()
  if (useful) {
    getDb()
      .prepare(
        `INSERT INTO experience_uses (id, useful_count, last_feedback_at, created_at, updated_at)
         VALUES (?, 1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET useful_count = useful_count + 1, last_feedback_at = excluded.last_feedback_at`,
      )
      .run(id, now, now, now)
  } else {
    getDb()
      .prepare(
        `INSERT INTO experience_uses (id, useless_count, last_feedback_at, created_at, updated_at)
         VALUES (?, 1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET useless_count = useless_count + 1, last_feedback_at = excluded.last_feedback_at`,
      )
      .run(id, now, now, now)
  }
}

/** 开关。不动 updated_at：开关是使用态不是内容修订，列表按 updated_at 排序，不该跳位。 */
export function setExperienceEnabled(id: string, enabled: boolean): void {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
    )
    .run(id, enabled ? 1 : 0, now, now)
}

/** 自动固化失败记账（对应 recordSopFailedAttempt）。 */
export function bumpExperienceSopAttempt(id: string): void {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, sop_attempts, sop_last_attempt_at, created_at, updated_at)
       VALUES (?, 1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET sop_attempts = sop_attempts + 1, sop_last_attempt_at = excluded.sop_last_attempt_at, updated_at = excluded.updated_at`,
    )
    .run(id, now, now, now)
}

/** 取代链：旧页记 superseded_by（对应旧 memory_pages 的同等写入）。 */
export function markExperienceSuperseded(id: string, newId: string): void {
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO experience_uses (id, superseded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET superseded_by = excluded.superseded_by, updated_at = excluded.updated_at`,
    )
    .run(id, newId, now, now)
}

export function deleteExperienceUses(id: string): void {
  const database = getDb()
  database.prepare('DELETE FROM experience_uses WHERE id = ?').run(id)
  // 取代链剪断：被删页若是别人的继任者，把指向它的 superseded_by 清空，避免死链
  database.prepare('UPDATE experience_uses SET superseded_by = NULL WHERE superseded_by = ?').run(id)
}
