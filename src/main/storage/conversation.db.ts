import type { Conversation, ConversationForkResult, ConversationIndexEntry, Message } from '../../shared/types/conversation'
import type { ContentBlock, ImageBlock, ToolResultBlock, ToolUseBlock } from '../../shared/types/agent'
import type { CompactionEvent } from '../../shared/agent-protocol/payloads'
import { toSandboxApprovalMode } from '../../shared/sandbox/policy'
import type { SandboxApprovalMode } from '../../shared/sandbox/policy'
import { toWorkMode } from '../../shared/work-mode'
import type { WorkMode } from '../../shared/work-mode'
import { extractSnippet } from '../../shared/search/snippet'
import { conversationKeyOf } from '../../shared/conversation-key'
import { buildSearchNeedles } from '../../shared/memory-pages'
import { escapeLikePattern } from '../../shared/memory/like-pattern'
import { getDb, isDbHealthy } from './database'
import { invalidateUsageReport } from './usage-report'
import { perfTime } from '../perf/perf-log'
import { clearConversationTaskBaselines } from '../preview/task-baseline'
import { clearSessionFileChanges } from '../agent/session-file-changes-store'
import type { BackgroundTaskKind, BackgroundTaskRecord, BackgroundTaskStatus } from '../../shared/types/background-tasks'
import { gzip as zlibGzip, gunzipSync } from 'node:zlib'
import { promisify } from 'node:util'

/** Guard for the setters below.
 *
 * Each of them may run before its conversation row exists and therefore
 * stub-inserts one. An empty id is not a conversation — it is the client's
 * "nothing is open" sentinel (the conversation list opens at `''`; see
 * shared/conversation-key) — and honouring it produced a row with an empty id:
 * title 新对话, no messages, and visible in the sidebar. The renderer no longer
 * sends one; this is the last line so a client bug cannot write junk. */
function isRealConversationId(id: string): boolean {
  if (conversationKeyOf(id)) return true
  console.warn('[DB] ignored a write for an empty conversation id')
  return false
}

/** Derive conversation type from ID for backward compatibility. */
export function deriveConvType(id: string): string {
  if (id.startsWith('canvas_')) return 'canvas'
  if (id.startsWith('spawn_') || id.startsWith('sub_')) return 'spawn'
  // Tool-studio conversations (M5R): owned by the tool center, never listed
  // as chat conversations — and not 'normal', so M8 workspace resolution
  // never mints them a working directory.
  if (id.startsWith('toolstudio_')) return 'tool'
  // Routine runs (M4) are main-authored artifacts, not user chats: a distinct
  // type keeps them out of every 'normal'-filtered surface (sidebar list,
  // title/message search, memory pipeline) — they are reached through the
  // routine center's run history instead.
  if (id.startsWith('routine_')) return 'routine'
  // SOP 固化运行（PLAN-experience-sop 刀三）与 routine 同一隐藏契约：main-authored
  // 转写不进聊天列表，更不进提取清扫的候选池（type='normal' 过滤）——否则固化
  // 代理自己的叙述会被一阶段扫成回声经验。经技能中心经验卡与完成通知触达。
  if (id.startsWith('sop_')) return 'routine'
  // 流水线阶段会话（PLAN-workflow-engine）：每阶段一个独立会话，main-authored
  // 转写与 routine/sop 同一隐藏契约——不进聊天列表/搜索/记忆提取候选池，经
  // RoutineCenter 工作流运行记录的节点行触达（转写跳转）。
  if (id.startsWith('pipe_')) return 'routine'
  // The routine / expert editors' form-assistant threads (form-assist family)
  // share the same hiding contract: reached only through their editor column,
  // never a chat row in any 'normal'-filtered surface.
  if (id.startsWith('expert_assist_')) return 'expert'
  return 'normal'
}

/** Tag a conversation's client origin (local UI vs ws extension session).
 *
 * Upserts rather than updates: a session is created *before* its first message
 * is persisted, so at stamping time the row often does not exist yet and a bare
 * UPDATE would silently do nothing — the row later created by message
 * persistence would carry no origin, which both leaks extension sessions into
 * the desktop chat list and hides them from the panel's own session list
 * (PLAN-browser-extension M1.4). */
export function updateConversationOrigin(id: string, origin: string, tabKey?: string): void {
  if (!isRealConversationId(id)) return
  const now = new Date().toISOString()
  getDb()
    .prepare(
      `INSERT INTO conversations (id, title, created_at, updated_at, type, rect_id, origin, tab_key)
       VALUES (?, '', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         origin = excluded.origin,
         tab_key = COALESCE(excluded.tab_key, tab_key)`
    )
    .run(id, now, now, deriveConvType(id), deriveRectId(id), origin, tabKey ?? null)
}

/** Hand every unscoped conversation of this origin to the calling tab.
 *
 * The 历史会话 list is scoped per Chrome tab (`tab_key`), but rows written
 * before that column existed — and every row the desktop side stamped with an
 * extension origin — carry none. Filtering them out would make a user's
 * existing history vanish on upgrade; instead the FIRST tab that opens the
 * panel adopts them, and isolation holds from then on. Idempotent: once a row
 * has a key this UPDATE no longer matches it, so a second tab adopting
 * concurrently takes only what the first left behind. */
export function adoptUnscopedConversations(origin: string, tabKey: string): void {
  getDb()
    .prepare(
      `UPDATE conversations SET tab_key = ?
       WHERE origin = ? AND tab_key IS NULL
         AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)`
    )
    .run(tabKey, origin)
}

/** Release the dead scopes of this origin (review_20261104 中3).
 *
 * The extension's scope map lives in chrome.storage.session, which clears on
 * browser exit: after a restart every stamped row carries a scope nothing
 * mints anymore — invisible to its scoped list (`tab_key = ?` matches
 * nothing), never adopted (`tab_key IS NULL` doesn't match), and hidden from
 * the desktop by the hosted-origin exclusion, so the whole history strands in
 * every UI while hosted-persistence keeps appending rows. The extension sends
 * its LIVE scope set with `session.list`; rows outside the set drop their
 * stamp here, and the adoption that runs next in the same call hands the
 * batch to the first tab that opens — history survives the browser restart
 * (same semantics as the desktop), while isolation within a browser session
 * is untouched (live scopes are never released). */
export function releaseDeadScopeConversations(origin: string, liveScopes: string[]): void {
  // Nothing alive ⇒ nothing can be told dead from alive: skip rather than
  // strip every stamp (a client bug must not mass-unscope the history).
  if (liveScopes.length === 0) return
  const placeholders = liveScopes.map(() => '?').join(',')
  getDb()
    .prepare(
      `UPDATE conversations SET tab_key = NULL
       WHERE origin = ? AND tab_key IS NOT NULL AND tab_key NOT IN (${placeholders})`
    )
    .run(origin, ...liveScopes)
}

/** Hand the legacy origin's rows to the install that now owns its own origin
 *  (2026-11-05, Chrome + 360 sharing one extension binary).
 *
 *  Rows written before `instanceId` carry the bare base origin; once an
 *  install lists with an instance id, those rows would otherwise live in a
 *  namespace no connection ever queries again (the panel lists its own origin
 *  only) — and the desktop's hosted exclusion hides them too, so the user's
 *  whole pre-upgrade history vanishes. The claim moves them.
 *
 *  Conservative by construction: only rows with NO scope (the classic legacy
 *  shape, adopted by the first tab as before) or with a scope THIS install
 *  holds live move. A still-running old-version install's live scopes are not
 *  in the caller's `liveScopes`, so its current history is never stolen; rows
 *  left behind by a dead browser session keep the legacy origin (unreachable
 *  from every UI either way — the accepted trade-off). */
export function claimLegacyScopeConversations(
  fromOrigin: string,
  toOrigin: string,
  liveScopes: string[],
): void {
  if (fromOrigin === toOrigin) return
  const live = liveScopes.length > 0 ? `OR tab_key IN (${liveScopes.map(() => '?').join(',')})` : ''
  getDb()
    .prepare(
      `UPDATE conversations SET origin = ?
       WHERE origin = ? AND (tab_key IS NULL ${live})
         AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)`
    )
    .run(toOrigin, fromOrigin, ...liveScopes)
}

/** Read a conversation's client origin (null when never stamped). */
export function getConversationOrigin(id: string): string | null {
  const row = getDb().prepare('SELECT origin FROM conversations WHERE id = ?').get(id) as { origin: string | null } | undefined
  return row?.origin ?? null
}

/** Read a conversation's stored title alone (null when the row is gone) — the
 *  hosted-transcript writer's rename guard, without getConversation's full
 *  message load. */
export function getConversationTitle(id: string): string | null {
  const row = getDb().prepare('SELECT title FROM conversations WHERE id = ?').get(id) as { title: string } | undefined
  return row?.title ?? null
}

/** 会话是否仍存在且未被软删（记忆整理器的「来源会话已删」信号；2026-12-21）。
 *  轻量存在性查询——不走 getConversation（那会把整段消息读出来）。 */
export function conversationExists(id: string): boolean {
  return !!getDb().prepare('SELECT 1 AS ok FROM conversations WHERE id = ? AND deleted_at IS NULL').get(id)
}

/** Recent conversations for one client origin — the browser extension's
 *  session list (PLAN-browser-extension M0.4, `session.list`). Carries the
 *  stored 授权 level so a remote client's approval control can show it.
 *
 *  Only conversations holding at least one message (2026-11-02): the origin
 *  stamp is an UPSERT at session creation (`updateConversationOrigin` — the
 *  row has to exist before the first message lands), so every
 *  `session.create` — a 新会话 click, a stale-id resume falling back to a
 *  fresh session — leaves a `title=''` stub behind. Listing those filled the
 *  panel's 历史会话 menu with 未命名会话 rows nothing can resume into (user
 *  report: 不应该有这么多). The desktop's welcome slices apply the same
 *  `messageCount > 0` rule. The CURRENT session's 授权 level must therefore
 *  not be looked up through this list any more — `agent.snapshot` carries it.
 *
 *  `tabKey` scopes the list to one Chrome tab (2026-11-03): the panel's
 *  history belongs to the tab, so a refresh or navigation in that tab reads
 *  the same list while two tabs never see each other's conversations. Omitted
 *  = unscoped (any non-panel caller); unscoped rows are adopted by the first
 *  tab that opens (`adoptUnscopedConversations`), never listed by a scoped
 *  query. */
export function listConversationsByOrigin(
  origin: string,
  limit = 50,
  tabKey?: string,
): Array<{ id: string; title: string; updatedAt: string; approvalMode?: SandboxApprovalMode }> {
  const scoped = tabKey ? 'AND c.tab_key = ?' : ''
  const args = tabKey ? [origin, tabKey, limit] : [origin, limit]
  const rows = getDb()
    .prepare(
      `SELECT c.id, c.title, c.updated_at, c.approval_mode FROM conversations c
       WHERE c.origin = ?
         AND c.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
         ${scoped}
       ORDER BY c.updated_at DESC LIMIT ?`
    )
    .all(...args) as Array<{ id: string; title: string; updated_at: string; approval_mode: string | null }>
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    updatedAt: r.updated_at,
    approvalMode: toSandboxApprovalMode(r.approval_mode),
  }))
}

/** Batch-persist tool results (called before nanoCompact / by the agent host).
 *  条目带可选 tool_name（渲染端从配对的 tool_use 块取，见
 *  engine/memory-extraction.ts）；缺席写 NULL，交给启动回填兜底。 */
export function persistToolResults(convId: string, results: Array<{ ref_id: string; conversation_id: string; message_id: string; block_index: number; tool_use_id: string; content: string; is_error: number; tool_name?: string | null }>): void {
  if (results.length === 0) return
  const database = getDb()
  // Ensure conversation exists (may be a new conversation not yet saved)
  database.prepare('INSERT OR IGNORE INTO conversations (id, title, created_at, updated_at, type, rect_id) VALUES (?, ?, ?, ?, ?, ?)').run(convId, '', new Date().toISOString(), new Date().toISOString(), deriveConvType(convId), deriveRectId(convId))
  const stmt = database.prepare(
    'INSERT OR IGNORE INTO tool_results (ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  database.transaction(() => {
    for (const r of results) stmt.run(r.ref_id, convId, r.message_id, r.block_index, r.tool_use_id, r.content, r.is_error, r.tool_name ?? null)
  })()
  invalidateUsageReport()
}

/** Extract rect_id from canvas conversation IDs (canvas_<rectId>_<ts>_<rand>). */
export function deriveRectId(id: string): string | null {
  if (!id.startsWith('canvas_')) return null
  const parts = id.split('_')
  return parts[1] || null
}

// ── Tool result helpers ──

/** tool_use_id → 工具名（2026-12-16 性能刀）：tool_results 行落库即带名字，
 *  统计侧的 script ROI（`tool_name='script'`）与工具榜（`GROUP BY tool_name`）
 *  才能免掉 json_each 全库解析。tool_use 块长在 assistant 消息上、tool_result
 *  块在其后的 user 消息上，所以名字要在保存的消息集合里按 id 找。 */
function toolNameIndex(messages: ReadonlyArray<Message>): (toolUseId: string) => string | undefined {
  const byId = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.contentBlocks ?? []) {
      const tu = block as ToolUseBlock
      if (block.type === 'tool_use' && tu.id && tu.name && !byId.has(tu.id)) byId.set(tu.id, tu.name)
    }
  }
  return (toolUseId: string) => byId.get(toolUseId)
}

/** Extract tool_result blocks into tool_results table. Returns sanitized blocks for content_blocks JSON. */
function sanitizeToolResults(
  blocks: ContentBlock[] | undefined,
  convId: string,
  msgId: string,
  nameOf: (toolUseId: string) => string | undefined,
  insertToolResult: (refId: string, convId: string, msgId: string, blockIndex: number, toolUseId: string, content: string, isError: number, toolName: string | null) => void
): ContentBlock[] | undefined {
  if (!blocks) return blocks
  let modified = false
  const out = blocks.map((block, idx) => {
    if (block.type !== 'tool_result') return block
    const trBlock = block as ToolResultBlock
    // Already has an ID (generated by renderer at creation time or from a previous save)
    if (trBlock.tool_result_id) {
      // Content may still be present (first save, renderer assigned ID before compression ran).
      // Don't write placeholder text to the table. Both glyphs: the current
      // ⟨archived: …⟩ nano form and the legacy bracket form (pre-2026-10-26).
      if (trBlock.content && !trBlock.content.startsWith('⟨archived:') && !trBlock.content.startsWith('[tool_result_id:')) {
        insertToolResult(trBlock.tool_result_id, convId, msgId, idx, trBlock.tool_use_id, trBlock.content, trBlock.is_error ? 1 : 0, nameOf(trBlock.tool_use_id) ?? null)
      }
      return { type: 'tool_result' as const, tool_use_id: trBlock.tool_use_id, tool_result_id: trBlock.tool_result_id, content: '' }
    }
    // No ID on the block. The renderer assigns tool_result_id for most paths,
    // but some (truncated/oversized rejections, adapter reconciliation) create
    // blocks without one. Derive a STABLE ref_id from message+tool_use so every
    // save writes the same row (INSERT OR REPLACE dedupes) — a fresh UUID here
    // would duplicate rows, since the mutation below only affects this IPC copy,
    // not the live renderer block.
    modified = true
    const toolResultId = `${msgId}_${trBlock.tool_use_id}`
    insertToolResult(toolResultId, convId, msgId, idx, trBlock.tool_use_id, trBlock.content, trBlock.is_error ? 1 : 0, nameOf(trBlock.tool_use_id) ?? null)
    // Mutate the original block so subsequent saves in this session detect it
    trBlock.tool_result_id = toolResultId
    return { type: 'tool_result' as const, tool_use_id: trBlock.tool_use_id, tool_result_id: toolResultId, content: '' }
  })
  return modified ? out : blocks
}

/** ImageBlocks persist as path + mediaType only (PLAN-0.5.3 二): `data` is the
 *  run-time base64 the engine re-fills per request (ensureImageData) — its
 *  bytes would balloon the content_blocks JSON (and with it every load) for a
 *  value that is DERIVABLE from the path. Returns the same array when nothing
 *  needed stripping. */
export function stripImageBlockData(blocks: ContentBlock[] | undefined): ContentBlock[] | undefined {
  if (!blocks?.some((b) => b.type === 'image' && !!(b as ImageBlock).data)) return blocks
  return blocks.map((b) => (b.type === 'image' ? { ...b, data: undefined } : b))
}

// ── Conversation CRUD ──

/**
 * Candidate updated_at derived from the messages being written: the newest
 * message timestamp, or `fallback` when the batch is empty. conversations.updated_at
 * means "last interaction time" (drives the sidebar ordering and its relative
 * label), so it must follow message data — stamping wall-clock "now" on every
 * write made merely viewing a conversation look recently active.
 */
function newestMessageAt(messages: ReadonlyArray<{ createdAt?: string }>, fallback: string): string {
  let newest = ''
  for (const m of messages) {
    if (m.createdAt && m.createdAt > newest) newest = m.createdAt
  }
  return newest || fallback
}

/** Hosted (browser-extension) client origins — their sessions never surface in
 *  the desktop chat list (裁定 3, PLAN-browser-extension). Kept in sync with
 *  client-registry.HOSTED_CLIENT_IDS (duplicated here to keep the DB layer
 *  free of agent-module imports). */
const HOSTED_ORIGINS = ['pulsemind-extension', 'anywhere-extension']

/** Origins carry a per-install suffix since 2026-11-05 (`base:instanceId` —
 *  Chrome and 360 load the same extension binary, so the bare base id named
 *  both installs at once). The exclusion must therefore catch the prefix
 *  family too, not just the exact base rows. The suffixes are matched with
 *  LIKE, whose wildcards (`%`/`_`) the base ids do not contain; the instance
 *  charset is `[A-Za-z0-9_-]`, so `base:%` cannot over-match a sibling origin. */
const HOSTED_ORIGIN_PREFIXES = HOSTED_ORIGINS.map((o) => `${o}:`)

/** The hosted-origin exclusion `listConversations` applies, shareable by the
 *  keyword searches (review_20261103 中1): hosted sessions now carry REAL
 *  messages and titles (hosted-persistence), so a LIKE hit let the desktop
 *  search center surface them — and clicking the hit called
 *  agentSessionCreate, whose UPSERT re-stamped the row's origin 'local' and
 *  yanked the conversation out of the extension's 历史会话 mid-flight. Same
 *  rule as the list; `alias` for queries that qualify the column. */
function hostedOriginExclusion(alias?: string): string {
  const col = alias ? `${alias}.origin` : 'origin'
  const placeholders = HOSTED_ORIGINS.map(() => '?').join(', ')
  const prefixGuards = HOSTED_ORIGIN_PREFIXES.map((p) => `${col} NOT LIKE '${p}%'`).join(' AND ')
  return `(${col} IS NULL OR (${col} NOT IN (${placeholders}) AND ${prefixGuards}))`
}

export function listConversations(): ConversationIndexEntry[] {
  const database = getDb()
  const rows = database
    .prepare(
      `WITH eligible AS (
        SELECT c.*
        FROM conversations c
        WHERE c.type = 'normal'
          AND c.deleted_at IS NULL
          AND ${hostedOriginExclusion('c')}
          -- 零消息行不是历史会话（2026-11-04 用户裁定「走克制版」）。任何 binding
          -- 写入（workspace mint / 授权 / 模型 / 项目 / 专家）都会经
          -- stubInsertConversation 铸一行 title='新对话' 的空存根，重启后它会以
          -- 「新对话」的身份留在侧栏——用户报的正是这个（浏览器任务容器零消息却
          -- 在左侧历史里可见）。与 listConversationsByOrigin、welcome 切片的
          -- messageCount > 0 同一条规则。容器自身的「无 DB 行」裁定不变：这里只是
          -- 让存根不可见，不阻止它存在。
          AND EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id)
      ),
      ranked AS (
        -- One pass over messages of eligible conversations instead of a
        -- correlated per-row subquery: row_number picks the latest message
        -- (existing = the join itself, no second EXISTS probe).
        SELECT m.conversation_id, m.content,
          ROW_NUMBER() OVER (
            PARTITION BY m.conversation_id
            ORDER BY m.created_at DESC, m.rowid DESC
          ) AS rn
        FROM messages m
        JOIN eligible c ON c.id = m.conversation_id
      )
      SELECT
        c.id, c.title, c.summary, c.keywords, c.pinned, c.created_at, c.updated_at, c.project_id, c.workspace_dir, c.approval_mode, c.profile_id, c.plan_mode, c.work_mode,
        r.content AS last_message,
        COALESCE(c.message_count, 0) AS message_count
      FROM eligible c
      JOIN ranked r ON r.conversation_id = c.id AND r.rn = 1
      ORDER BY c.pinned DESC, c.created_at DESC`
    )
    .all(...HOSTED_ORIGINS) as Array<{
      id: string; title: string; summary: string | null; keywords: string | null
      pinned: number; created_at: string; updated_at: string
      last_message: string | null; message_count: number; project_id: string | null
      workspace_dir: string | null; approval_mode: string | null
      profile_id: string | null; plan_mode: number | null; work_mode: string | null
    }>

  return rows.map((r) => ({
    id: r.id, title: r.title,
    summary: r.summary || undefined, keywords: r.keywords || undefined,
    pinned: r.pinned === 1, lastMessage: r.last_message?.slice(0, 100) || null,
    projectId: r.project_id || 'default',
    workspaceDir: r.workspace_dir || undefined,
    approvalMode: toSandboxApprovalMode(r.approval_mode),
    planMode: r.plan_mode === 1,
    workMode: toWorkMode(r.work_mode),
    profileId: r.profile_id || undefined,
    messageCount: r.message_count, createdAt: r.created_at, updatedAt: r.updated_at
  }))
}

// ── Background task ledger (PLAN-subagent-unification M3) ──────────────
export function upsertBackgroundTask(task: BackgroundTaskRecord): void {
  const database = getDb()
  database.prepare(
    `INSERT INTO background_tasks
       (id, root_conversation_id, kind, title, status, sub_conversation_id, plan_id, created_at, finished_at, result_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       root_conversation_id = excluded.root_conversation_id,
       kind = excluded.kind,
       title = excluded.title,
       status = excluded.status,
       sub_conversation_id = excluded.sub_conversation_id,
       plan_id = excluded.plan_id,
       finished_at = excluded.finished_at,
       result_json = excluded.result_json`
  ).run(
    task.id, task.rootConversationId, task.kind, task.title || '', task.status,
    task.subConversationId ?? null, task.planId ?? null, task.createdAt,
    task.finishedAt ?? null, task.result ? JSON.stringify(task.result) : null
  )
}

export function listBackgroundTasks(rootConversationId: string): BackgroundTaskRecord[] {
  const rows = getDb().prepare(
    `SELECT id, root_conversation_id, kind, title, status, sub_conversation_id, plan_id, created_at, finished_at, result_json
       FROM background_tasks WHERE root_conversation_id = ? ORDER BY created_at ASC`
  ).all(rootConversationId) as Array<{
    id: string; root_conversation_id: string; kind: string; title: string; status: string
    sub_conversation_id: string | null; plan_id: string | null; created_at: string
    finished_at: string | null; result_json: string | null
  }>
  return rows.map((r) => ({
    id: r.id,
    rootConversationId: r.root_conversation_id,
    kind: r.kind as BackgroundTaskKind,
    title: r.title,
    status: r.status as BackgroundTaskStatus,
    subConversationId: r.sub_conversation_id ?? undefined,
    planId: r.plan_id ?? undefined,
    createdAt: r.created_at,
    finishedAt: r.finished_at ?? undefined,
    result: r.result_json ? (() => { try { return JSON.parse(r.result_json) as Record<string, unknown> } catch { return undefined } })() : undefined,
  }))
}

/** Startup recovery: queued/running rows cannot resume after a restart —
 *  stamp them interrupted (engine first load turns these into notices). */
export function markInterruptedBackgroundTasks(): number {
  const r = getDb().prepare(
    "UPDATE background_tasks SET status = 'interrupted', finished_at = ? WHERE status IN ('queued', 'running')"
  ).run(new Date().toISOString())
  return r.changes
}

export function clearBackgroundTasksForConversation(id: string): void {
  try {
    getDb().prepare('DELETE FROM background_tasks WHERE root_conversation_id = ? OR sub_conversation_id = ?').run(id, id)
  } catch { /* best-effort */ }
}

// ── ForkSeed 指针存储（PLAN-subagent-unification M2）─────────────────────
// A fork child's prefix is an immutable compressed wire snapshot shared by all
// forks of the same parent request prefix. The child conversation row stores
// only its own tail messages; readers compose seed + tail on demand.
export interface ForkSeedPayload {
  version: 1
  sessionContext: string | null
  finalMessages: Array<{
    id?: string
    role: 'user' | 'assistant'
    contentBlocks?: unknown[]
    createdAt?: string
    [k: string]: unknown
  }>
}

export interface SaveForkSeedInput {
  rootConversationId: string
  prefixKey: string
  sessionContext: string | null
  finalMessages: unknown[]
}

const gzipAsync = promisify(zlibGzip)
const SEED_CACHE_MAX = 6
const seedCache = new Map<string, ForkSeedPayload>()
const seedInflight = new Map<string, Promise<string>>()
let seedSeq = 0

function seedCachePut(id: string, payload: ForkSeedPayload): void {
  seedCache.delete(id)
  seedCache.set(id, payload)
  while (seedCache.size > SEED_CACHE_MAX) {
    const oldest = seedCache.keys().next().value
    if (oldest === undefined) break
    seedCache.delete(oldest)
  }
}

export function clearForkSeedCache(): void {
  seedCache.clear()
}

/** Build/gzip/store a fork seed. Payload is serialized synchronously (callers
 *  may pass snapshot-owned arrays that will later mutate in the child); only
 *  compression + DB write are async, and concurrent same-prefix requests merge
 *  onto one in-flight build. */
export function saveForkSeed(input: SaveForkSeedInput): Promise<string> {
  const dedupeKey = `${input.rootConversationId}\u0000${input.prefixKey}`
  const existingInflight = seedInflight.get(dedupeKey)
  if (existingInflight) return existingInflight
  let raw: string
  try {
    const payload: ForkSeedPayload = {
      version: 1,
      sessionContext: input.sessionContext ?? null,
      finalMessages: input.finalMessages as ForkSeedPayload['finalMessages'],
    }
    raw = JSON.stringify(payload)
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)))
  }
  const database = getDb()
  const existing = database
    .prepare('SELECT id FROM fork_seeds WHERE root_conversation_id = ? AND prefix_key = ?')
    .get(input.rootConversationId, input.prefixKey) as { id: string } | undefined
  if (existing?.id) return Promise.resolve(existing.id)

  const p = gzipAsync(Buffer.from(raw, 'utf8'), { level: 1 }).then((compressed) => {
    const db = getDb()
    const now = new Date().toISOString()
    const id = `fseed_${Date.now().toString(36)}_${(++seedSeq).toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    db.prepare(
      `INSERT OR IGNORE INTO fork_seeds (id, root_conversation_id, prefix_key, payload, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(id, input.rootConversationId, input.prefixKey, compressed, now)
    const row = db
      .prepare('SELECT id FROM fork_seeds WHERE root_conversation_id = ? AND prefix_key = ?')
      .get(input.rootConversationId, input.prefixKey) as { id: string } | undefined
    return row?.id || id
  }).finally(() => {
    seedInflight.delete(dedupeKey)
  })
  seedInflight.set(dedupeKey, p)
  return p
}

/** Load + decompress a seed payload (sync; LRU-cached parsed payload). Always
 *  returns a fresh deep copy to callers so hydrate/fork mutations cannot leak
 *  into the cache. */
export function loadForkSeedPayload(seedId: string): ForkSeedPayload | null {
  if (!seedId) return null
  const cached = seedCache.get(seedId)
  if (cached) {
    seedCache.delete(seedId)
    seedCache.set(seedId, cached)
    return cloneSeedPayload(cached)
  }
  const row = getDb()
    .prepare('SELECT payload FROM fork_seeds WHERE id = ?')
    .get(seedId) as { payload: Buffer | Uint8Array | string } | undefined
  if (!row?.payload) return null
  try {
    const buf = typeof row.payload === 'string' ? Buffer.from(row.payload, 'base64') : Buffer.from(row.payload)
    const parsed = JSON.parse(gunzipSync(buf).toString('utf8')) as ForkSeedPayload
    if (!parsed || !Array.isArray(parsed.finalMessages)) return null
    seedCachePut(seedId, parsed)
    return cloneSeedPayload(parsed)
  } catch (err) {
    console.warn(`[DB] fork seed ${seedId} unreadable:`, err instanceof Error ? err.message : err)
    return null
  }
}

function cloneSeedPayload(payload: ForkSeedPayload): ForkSeedPayload {
  return JSON.parse(JSON.stringify(payload)) as ForkSeedPayload
}

/** Delete fork seeds no conversation references any more. Called after hard
 *  deletes and on startup; parent deletion keeps referenced seeds intact. */
export function cleanupOrphanForkSeeds(): number {
  const database = getDb()
  const r = database
    .prepare('DELETE FROM fork_seeds WHERE id NOT IN (SELECT fork_seed_id FROM conversations WHERE fork_seed_id IS NOT NULL)')
    .run()
  if (r.changes > 0) invalidateUsageReport()
  return r.changes
}

function textOfBlocks(blocks: unknown[]): string {
  const parts: string[] = []
  for (const b of blocks) {
    if (b && typeof b === 'object' && (b as { type?: string }).type === 'text') {
      const text = (b as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n')
}

/** Convert one wire snapshot message into the persisted Message shape used by
 *  composed conversation readers. Token columns stay empty: fork children's
 *  usage must only count their own tail. */
function seedAgentMessageToMessage(
  m: ForkSeedPayload['finalMessages'][number],
  seedId: string,
  idx: number
): Message {
  const rawBlocks = Array.isArray(m.contentBlocks) ? m.contentBlocks : []
  const text = textOfBlocks(rawBlocks)
  const fallbackContent = (m as unknown as { content?: unknown }).content
  return {
    id: typeof m.id === 'string' && m.id ? m.id : `seed_${seedId}_${idx}`,
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: text || (typeof fallbackContent === 'string' ? fallbackContent : ''),
    contentBlocks: rawBlocks.length > 0 ? JSON.parse(JSON.stringify(rawBlocks)) as ContentBlock[] : undefined,
    createdAt: typeof m.createdAt === 'string' && m.createdAt ? m.createdAt : new Date(0).toISOString(),
  }
}

function composedSeedMessages(seedId: string): Message[] {
  const payload = loadForkSeedPayload(seedId)
  if (!payload) return []
  return payload.finalMessages.map((m, i) => seedAgentMessageToMessage(m, seedId, i))
}

export function getConversation(id: string): Conversation | null {
  const database = getDb()
  const conv = database
    .prepare('SELECT id, title, summary, keywords, history_summary, history_summary_frontier, approval_mode, profile_id, plan_mode, work_mode, fork_seed_id, inherited_message_count, created_at, updated_at FROM conversations WHERE id = ?')
    .get(id) as { id: string; title: string; summary: string | null; keywords: string | null; history_summary: string | null; history_summary_frontier: string | null; approval_mode: string | null; profile_id: string | null; plan_mode: number | null; work_mode: string | null; fork_seed_id: string | null; inherited_message_count: number | null; created_at: string; updated_at: string } | undefined
  if (!conv) return null

  const messages = database
    .prepare(
      'SELECT id, role, content, content_blocks, created_at, liked, favorited, processing_ms, ttft_ms, request_ms, input_tokens, output_tokens, cached_tokens, auto_summary, compressed_ids FROM messages WHERE conversation_id = ? ORDER BY created_at ASC'
    )
    .all(id) as Array<{ id: string; role: string; content: string; content_blocks: string | null; created_at: string; liked: number | null; favorited: number | null; processing_ms: number | null; ttft_ms: number | null; request_ms: number | null; input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null; auto_summary: number | null; compressed_ids: string | null }>

  return {
    id: conv.id, title: conv.title, summary: conv.summary || undefined,
    keywords: conv.keywords || undefined,
    historySummary: conv.history_summary || undefined,
    historySummaryFrontier: conv.history_summary_frontier || undefined,
    approvalMode: toSandboxApprovalMode(conv.approval_mode),
    planMode: conv.plan_mode === 1,
    workMode: toWorkMode(conv.work_mode),
    profileId: conv.profile_id || undefined,
    messages: [
      ...(conv.fork_seed_id ? composedSeedMessages(conv.fork_seed_id) : []),
      ...messages.map((m) => ({
        id: m.id, role: m.role as 'user' | 'assistant',
        content: m.content,
        contentBlocks: m.content_blocks ? JSON.parse(m.content_blocks) : undefined,
        createdAt: m.created_at, liked: m.liked === 1, favorited: m.favorited === 1,
        processingMs: m.processing_ms ?? undefined,
        ttftMs: m.ttft_ms ?? undefined, requestMs: m.request_ms ?? undefined,
        inputTokens: m.input_tokens ?? undefined,
        outputTokens: m.output_tokens ?? undefined,
        promptCacheHitTokens: m.cached_tokens ?? undefined,
        autoSummary: m.auto_summary === 1 || undefined,
        compressedIds: m.compressed_ids ? JSON.parse(m.compressed_ids) : undefined
      }))
    ],
    forkSeedId: conv.fork_seed_id || undefined,
    inheritedMessageCount: conv.inherited_message_count ?? 0,
    createdAt: conv.created_at, updatedAt: conv.updated_at
  }
}

export function saveConversation(conversation: Conversation): void {
  // PLAN-long-task-perf M0-T2: the synchronous full-conversation SQLite write
  // is the other perf-gate suspect (B6) — the wrapper keeps the body untouched.
  // Lazy label factory avoids full JSON.stringify of contentBlocks when perf logging is off.
  perfTime(
    () => `saveConversation conv=${conversation.id} msgs=${conversation.messages?.length ?? 0} bytes≈${(conversation.messages ?? []).reduce((n, m) => n + JSON.stringify(m.contentBlocks ?? []).length, 0)}`,
    () => saveConversationInner(conversation)
  )
}

function saveConversationInner(conversation: Conversation): void {
  const database = getDb()
  const now = new Date().toISOString()
  // updated_at is the newest message time — but monotonic (PLAN T11): a full
  // save carrying older message data must never drag it below what a
  // concurrent append already stamped (sidebar ordering would jump).
  const lastMsgAt = newestMessageAt(conversation.messages || [], now)

  const upsertConv = database.prepare(
    `INSERT INTO conversations (id, title, created_at, updated_at, type, rect_id, history_summary, history_summary_frontier, fork_seed_id, inherited_message_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title,
       updated_at = MAX(conversations.updated_at, excluded.updated_at),
       history_summary = excluded.history_summary, history_summary_frontier = excluded.history_summary_frontier,
       fork_seed_id = COALESCE(excluded.fork_seed_id, conversations.fork_seed_id),
       inherited_message_count = CASE WHEN excluded.fork_seed_id IS NOT NULL THEN excluded.inherited_message_count ELSE conversations.inherited_message_count END,
       -- 写即复活（软删除 2026-12-12）：仍有人写这个 id 说明会话还活着（撤销
       -- 前的滞留写、hosted 会话续写），行必须回到可见态，否则 purge 会把一条
       -- 活着的会话连消息一起硬删。渲染端的 teardown 契约（forget + dispose）
       -- 才是「删除后不许再写」的那道门，这里只保证真写了就不算已删。
       deleted_at = NULL`
  )
  const upsertMsg = database.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, content_blocks, created_at, liked, favorited, processing_ms, ttft_ms, request_ms, input_tokens, output_tokens, cached_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       role = excluded.role, content = excluded.content, content_blocks = excluded.content_blocks,
       created_at = excluded.created_at,
       liked = excluded.liked,
       favorited = messages.favorited,
       processing_ms = excluded.processing_ms, ttft_ms = excluded.ttft_ms, request_ms = excluded.request_ms, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cached_tokens = excluded.cached_tokens`
  )
  const insertTokenUsage = database.prepare(
    'INSERT OR REPLACE INTO token_usage (id, input_tokens, output_tokens, cached_tokens, created_at) VALUES (?, ?, ?, ?, ?)'
  )
  const insertToolResult = database.prepare(
    'INSERT OR REPLACE INTO tool_results (ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  const nameOf = toolNameIndex(conversation.messages || [])
  // P3-c (PLAN-security-hardening): a full save is the authority on what this
  // conversation holds, so rows it omits are residue — compaction truncation
  // and message deletion used to leave them forever (saveConversation is a
  // pure UPSERT). The reconciliation JSON is json_each-fed because a long
  // conversation would blow SQLite's bound-variable cap with `IN (?,?,…)`;
  // tool_results needs its own DELETE because its FK is conversation_id only
  // (database.ts) — dropped message rows do not drag their tool results along,
  // and both id columns are global primary keys a residue row would swallow
  // for any future reuse. Deliberately NOT added to appendConversationMessages:
  // append is append-only semantics ("只 upsert 指定消息" — its own comment),
  // and a reconciliation there would delete exactly the rows that did not
  // travel with the payload.
  const deleteMessagesNotIn = database.prepare(
    'DELETE FROM messages WHERE conversation_id = ? AND id NOT IN (SELECT value FROM json_each(?))'
  )
  const deleteToolResultsNotIn = database.prepare(
    'DELETE FROM tool_results WHERE conversation_id = ? AND message_id NOT IN (SELECT value FROM json_each(?))'
  )

  const save = database.transaction(() => {
    upsertConv.run(conversation.id, conversation.title || '新对话', conversation.createdAt || now, lastMsgAt, deriveConvType(conversation.id), deriveRectId(conversation.id), conversation.historySummary || null, conversation.historySummaryFrontier || null, conversation.forkSeedId || null, conversation.inheritedMessageCount ?? 0)

    // Message ids are generated BEFORE the loop: upsertMsg and the token_usage
    // row must share one id (a per-row `|| random` here once let the two calls
    // mint DIFFERENT ids for the same message), and the reconciliation list
    // must name the ids actually used — a generated id that stayed outside
    // savedIds would be inserted and then immediately deleted by our own
    // cleanup in the same transaction.
    const savedIds: string[] = []
    for (const msg of conversation.messages || []) {
      const msgId = msg.id || `msg_${conversation.id}_${now}_${savedIds.length}`
      const sanitized = stripImageBlockData(sanitizeToolResults(msg.contentBlocks, conversation.id, msgId, nameOf, (refId, convId, msgId2, blockIdx, toolUseId, content, isErr, toolName) => {
        insertToolResult.run(refId, convId, msgId2, blockIdx, toolUseId, content, isErr, toolName)
      }))
      upsertMsg.run(
        msgId,
        conversation.id, msg.role, msg.content || '',
        sanitized ? JSON.stringify(sanitized) : null,
        msg.createdAt || now, msg.liked ? 1 : 0, msg.favorited ? 1 : 0,
        msg.processingMs ?? null, msg.ttftMs ?? null, msg.requestMs ?? null,
        msg.inputTokens ?? null, msg.outputTokens ?? null, msg.promptCacheHitTokens ?? null
      )
      if (msg.inputTokens || msg.outputTokens) {
        insertTokenUsage.run(
          `tu_${msgId}`,
          msg.inputTokens || 0, msg.outputTokens || 0, msg.promptCacheHitTokens || 0, msg.createdAt || now
        )
      }
      savedIds.push(msgId)
    }

    // Same transaction as the upserts — the list and the rows it authorizes
    // land atomically, and a crash mid-save leaves the previous consistent set.
    const savedIdsJson = JSON.stringify(savedIds)
    deleteMessagesNotIn.run(conversation.id, savedIdsJson)
    deleteToolResultsNotIn.run(conversation.id, savedIdsJson)
  })
  save()
  invalidateUsageReport()
}

/** Append-only save: upserts conversation + only the specified messages (not all). */
export function appendConversationMessages(
  convId: string,
  title: string,
  messages: Message[],
  meta?: { forkSeedId?: string; inheritedMessageCount?: number }
): void {
  const database = getDb()
  const now = new Date().toISOString()

  const upsertConv = database.prepare(
    `INSERT INTO conversations (id, title, created_at, updated_at, type, rect_id, fork_seed_id, inherited_message_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET title = excluded.title,
       updated_at = MAX(conversations.updated_at, excluded.updated_at),
       fork_seed_id = COALESCE(excluded.fork_seed_id, conversations.fork_seed_id),
       inherited_message_count = CASE WHEN excluded.fork_seed_id IS NOT NULL THEN excluded.inherited_message_count ELSE conversations.inherited_message_count END,
       -- 写即复活（同 saveConversationInner）：追加写同样证明会话活着。
       deleted_at = NULL`
  )
  const upsertMsg = database.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, content_blocks, created_at, liked, favorited, processing_ms, ttft_ms, request_ms, input_tokens, output_tokens, cached_tokens)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       role = excluded.role, content = excluded.content, content_blocks = excluded.content_blocks,
       created_at = excluded.created_at,
       liked = excluded.liked,
       favorited = messages.favorited,
       processing_ms = excluded.processing_ms, ttft_ms = excluded.ttft_ms, request_ms = excluded.request_ms, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cached_tokens = excluded.cached_tokens`
  )
  const insertTokenUsage = database.prepare(
    'INSERT OR REPLACE INTO token_usage (id, input_tokens, output_tokens, cached_tokens, created_at) VALUES (?, ?, ?, ?, ?)'
  )
  const insertToolResult = database.prepare(
    'INSERT OR REPLACE INTO tool_results (ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )

  const nameOf = toolNameIndex(messages)
  const save = database.transaction(() => {
    upsertConv.run(convId, title || '新对话', now, newestMessageAt(messages, now), deriveConvType(convId), deriveRectId(convId), meta?.forkSeedId || null, meta?.inheritedMessageCount ?? 0)
    for (const msg of messages) {
      const sanitized = stripImageBlockData(sanitizeToolResults(msg.contentBlocks, convId, msg.id, nameOf, (refId, convId2, msgId, blockIdx, toolUseId, content, isErr, toolName) => {
        insertToolResult.run(refId, convId2, msgId, blockIdx, toolUseId, content, isErr, toolName)
      }))
      upsertMsg.run(
        msg.id,
        convId, msg.role, msg.content || '',
        sanitized ? JSON.stringify(sanitized) : null,
        msg.createdAt || now, msg.liked ? 1 : 0, msg.favorited ? 1 : 0,
        msg.processingMs ?? null, msg.ttftMs ?? null, msg.requestMs ?? null,
        msg.inputTokens ?? null, msg.outputTokens ?? null, msg.promptCacheHitTokens ?? null
      )
      if (msg.inputTokens || msg.outputTokens) {
        insertTokenUsage.run(
          `tu_${msg.id}`,
          msg.inputTokens || 0, msg.outputTokens || 0, msg.promptCacheHitTokens || 0, msg.createdAt || now
        )
      }
    }
  })
  save()
  invalidateUsageReport()
}

/** Targeted metadata update for like/favorite toggles. */
export function updateMessageMetadata(
  msgId: string,
  data: { liked?: boolean; favorited?: boolean }
): void {
  const database = getDb()
  const updates: string[] = []
  const params: unknown[] = []
  if (data.liked !== undefined) { updates.push('liked = ?'); params.push(data.liked ? 1 : 0) }
  if (data.favorited !== undefined) { updates.push('favorited = ?'); params.push(data.favorited ? 1 : 0) }
  if (updates.length === 0) return
  params.push(msgId)
  database.prepare(`UPDATE messages SET ${updates.join(', ')} WHERE id = ?`).run(...params)
}

/** Targeted runtime-stats update for the turn clock and token counts.
 *
 *  `upsertMsg` already carries these columns, but it only runs on a FULL save —
 *  and a finished turn never triggers one. The engine stamps the turn's total on
 *  its final assistant message long after that message was INSERTed, so without
 *  this write the number reached the renderer's mirror and died there: reopening
 *  the conversation read the single-round value straight back out of the DB
 *  (user report 2026-11-06, 「处理时间只算了一部分」). */
export function updateMessageStats(
  msgId: string,
  data: { processingMs?: number; ttftMs?: number; requestMs?: number; inputTokens?: number; outputTokens?: number; promptCacheHitTokens?: number }
): void {
  // Nowhere to write when no DB is open: this runs from the session-manager's
  // per-notify diff, which the vitest harness exercises without initializing one
  // (`getDb()` would throw there).
  if (!isDbHealthy()) return
  const database = getDb()
  const updates: string[] = []
  const params: unknown[] = []
  if (data.processingMs !== undefined) { updates.push('processing_ms = ?'); params.push(data.processingMs) }
  if (data.ttftMs !== undefined) { updates.push('ttft_ms = ?'); params.push(data.ttftMs) }
  if (data.requestMs !== undefined) { updates.push('request_ms = ?'); params.push(data.requestMs) }
  if (data.inputTokens !== undefined) { updates.push('input_tokens = ?'); params.push(data.inputTokens) }
  if (data.outputTokens !== undefined) { updates.push('output_tokens = ?'); params.push(data.outputTokens) }
  if (data.promptCacheHitTokens !== undefined) { updates.push('cached_tokens = ?'); params.push(data.promptCacheHitTokens) }
  if (updates.length === 0) return
  params.push(msgId)
  database.prepare(`UPDATE messages SET ${updates.join(', ')} WHERE id = ?`).run(...params)
}

/** Stub-insert the minimal conversation row one binding write needs. The row
 *  itself is materialized by the first save, but a binding (project / expert /
 *  approval / workspace) can be chosen before that — usually before the row
 *  exists — so the write stubs a row in to carry it. The binding columns are
 *  bound by NAME: this family was once written with positional `?` params and
 *  setConversationProject bound the project id into `type` (and 'normal' into
 *  project_id), which made every project-mode first message invisible to the
 *  type='normal' list (repaired 2026-09-17, see repairSwappedProjectBindings). */
function stubInsertConversation(id: string, binding: Record<string, string | number>): void {
  const now = new Date().toISOString()
  const cols = { title: '新对话', type: deriveConvType(id), created_at: now, updated_at: now, ...binding }
  const names = Object.keys(cols)
  getDb()
    .prepare(`INSERT INTO conversations (id, ${names.join(', ')}) VALUES (@id, ${names.map((n) => '@' + n).join(', ')})`)
    .run({ id, ...cols })
}

/** Attach a conversation to a project (PLAN-0.4.0 M3.6). Called at conversation
 *  creation — usually before the row exists — so it stub-inserts the row.
 *  `saveConversation` later upserts without touching project_id, so the
 *  binding survives. */
export function setConversationProject(id: string, projectId: string): void {
  if (!isRealConversationId(id)) return
  const r = getDb().prepare('UPDATE conversations SET project_id = ? WHERE id = ?').run(projectId, id)
  if (r.changes === 0 && projectId !== 'default') {
    stubInsertConversation(id, { project_id: projectId })
  }
}

/** Resolve a conversation's project binding ('default' when unbound). */
export function getConversationProjectId(id: string): string {
  const row = getDb().prepare('SELECT project_id FROM conversations WHERE id = ?').get(id) as { project_id: string | null } | undefined
  return row?.project_id || 'default'
}

/** Store the conversation's tool-approval choice. Same stub-insert contract as
 *  setConversationExpert: may run before the row exists, and later upserts never
 *  touch approval_mode, so the choice survives. */
export function setConversationApprovalMode(id: string, mode: SandboxApprovalMode): void {
  if (!isRealConversationId(id)) return
  const r = getDb().prepare('UPDATE conversations SET approval_mode = ? WHERE id = ?').run(mode, id)
  if (r.changes === 0) {
    stubInsertConversation(id, { approval_mode: mode })
  }
}

/** Read the persisted compaction fact (P1-B, 2026-11-17).
 *
 *  `onCompaction` is fire-and-forget, so `engine.lastCompaction` lives only in
 *  memory: a desktop restart used to lose the 已压缩 chip, and the ring fell back
 *  to the pre-compaction watermark (too high) until the next request re-anchored
 *  it. Absent, unreadable and foreign-shaped all answer null — an honest
 *  absence, never a fabricated empty event. */
export function getLastCompaction(id: string): CompactionEvent | null {
  if (!conversationKeyOf(id)) return null
  const row = getDb().prepare('SELECT last_compaction FROM conversations WHERE id = ?').get(id) as { last_compaction: string | null } | undefined
  if (!row?.last_compaction) return null
  try {
    const parsed = JSON.parse(row.last_compaction) as CompactionEvent
    // Shape sentinel beside the JSON guard: a parseable but foreign-shaped
    // payload (a field renamed in a later release, a hand-edited row) must
    // also read as absence — the ring's projection orders messages against
    // `ts` and rebases on `tokensAfter`, so those two decide; anything else
    // trusting the rest of the shape is a fabrication this reader refuses.
    if (typeof parsed?.ts !== 'number' || !Number.isFinite(parsed.ts) || typeof parsed?.tokensAfter !== 'number' || !Number.isFinite(parsed.tokensAfter)) return null
    return parsed
  } catch {
    return null
  }
}

/** Persist the compaction fact. Same stub-insert contract as
 *  setConversationApprovalMode: may run before the row exists. A null event
 *  clears the column and deliberately does NOT stub-insert — an absent row and a
 *  cleared column read back identically, and stubInsertConversation only takes
 *  string bindings. */
export function setLastCompaction(id: string, event: CompactionEvent | null): void {
  if (!isRealConversationId(id)) return
  const json = event ? JSON.stringify(event) : null
  const r = getDb().prepare('UPDATE conversations SET last_compaction = ? WHERE id = ?').run(json, id)
  if (r.changes === 0 && json) {
    stubInsertConversation(id, { last_compaction: json })
  }
}

/** Resolve a conversation's approval choice (undefined = never chosen). */
export function getConversationApprovalMode(id: string): SandboxApprovalMode | undefined {
  const row = getDb().prepare('SELECT approval_mode FROM conversations WHERE id = ?').get(id) as { approval_mode: string | null } | undefined
  return toSandboxApprovalMode(row?.approval_mode)
}

/** 计划模式（2026-12-31）：按会话的只读规划开关。与 approval_mode 同一
 *  stub-insert 契约——首条消息前欢迎页也能先选，行还没物化时 stub 一行带住
 *  选择，后续 upsert 不碰 plan_mode。 */
export function setConversationPlanMode(id: string, enabled: boolean): void {
  if (!isRealConversationId(id)) return
  const value = enabled ? 1 : 0
  const r = getDb().prepare('UPDATE conversations SET plan_mode = ? WHERE id = ?').run(value, id)
  if (r.changes === 0) {
    stubInsertConversation(id, { plan_mode: value })
  }
}

/** 会话当前是否处于计划模式（缺失/0 = 执行模式）。 */
export function getConversationPlanMode(id: string): boolean {
  const row = getDb().prepare('SELECT plan_mode FROM conversations WHERE id = ?').get(id) as { plan_mode: number | null } | undefined
  return row?.plan_mode === 1
}

/** 工作模式（2027-01-01）：按会话持久化的提示词引导档位（auto/quality/speed）。
 *  与 plan_mode 同一 stub-insert 契约——首条消息前欢迎页也能先选，行还没
 *  物化时 stub 一行带住选择，后续 upsert 不碰 work_mode。 */
export function setConversationWorkMode(id: string, mode: WorkMode): void {
  if (!isRealConversationId(id)) return
  const value = toWorkMode(mode)
  const r = getDb().prepare('UPDATE conversations SET work_mode = ? WHERE id = ?').run(value, id)
  if (r.changes === 0) {
    stubInsertConversation(id, { work_mode: value })
  }
}

/** 会话当前工作模式（缺失/损坏 = 'auto'）。 */
export function getConversationWorkMode(id: string): WorkMode {
  const row = getDb().prepare('SELECT work_mode FROM conversations WHERE id = ?').get(id) as { work_mode: string | null } | undefined
  return toWorkMode(row?.work_mode)
}

/** Pin the conversation to an LLM profile (null = unpin → follow the global
 *  default again). Same stub-insert contract as setConversationApprovalMode:
 *  may run before the row exists (the welcome composer's model picker), and
 *  later upserts never touch profile_id, so the choice survives. */
export function setConversationProfile(id: string, profileId: string | null): void {
  if (!isRealConversationId(id)) return
  const r = getDb().prepare('UPDATE conversations SET profile_id = ? WHERE id = ?').run(profileId, id)
  if (r.changes === 0 && profileId) {
    stubInsertConversation(id, { profile_id: profileId })
  }
}

/** Resolve a conversation's own model choice (undefined = never chosen — the
 *  conversation follows the global default). */
export function getConversationProfileId(id: string): string | undefined {
  const row = getDb().prepare('SELECT profile_id FROM conversations WHERE id = ?').get(id) as { profile_id: string | null } | undefined
  return row?.profile_id || undefined
}

/** The conversation's resolved working directory (M8), or null before the
 *  first session — used to jail browser file uploads (A-M4). */
export function getConversationWorkspaceDir(id: string): string | null {
  const row = getDb().prepare('SELECT workspace_dir FROM conversations WHERE id = ?').get(id) as { workspace_dir: string | null } | undefined
  return row?.workspace_dir || null
}

/** Store the conversation's resolved working directory (PLAN-0.4.0 M8).
 *  Like the other binding setters, this can run before the row exists (the row is
 *  materialized by the first save), so it stub-inserts when needed. */
export function setConversationWorkspaceDir(id: string, workspaceDir: string): void {
  if (!isRealConversationId(id)) return
  const r = getDb().prepare('UPDATE conversations SET workspace_dir = ? WHERE id = ?').run(workspaceDir, id)
  if (r.changes === 0) {
    stubInsertConversation(id, { workspace_dir: workspaceDir })
  }
}

/** Worktree 清理改绑（worktree parity，2026-12-16）：管理器删除一棵树后，
 *  普通会话里还指着这棵树的 workspace_dir 改绑到主检出——目录已不存在，
 *  留着只会让首次写入把树路径重建为脱离 git 的普通空目录。项目绑定行不动：
 *  它们的语义锚在 projects.workspace_dir，这里改了会跟项目面分叉，悬空
 *  横幅按行逐个给恢复动作。返回改绑行数（0 = 无行引用或参数退化）。 */
export function rebindConversationsFromWorkspaceDir(fromDir: string, toDir: string): number {
  if (!fromDir || !toDir || fromDir === toDir) return 0
  const r = getDb()
    .prepare('UPDATE conversations SET workspace_dir = ? WHERE workspace_dir = ? AND deleted_at IS NULL AND project_id IS NULL')
    .run(toDir, fromDir)
  return r.changes
}

// ── Worktree grants (worktree follow-up, 2026-12-17) ──
// Per-session write grants for trees the session created via the agent face.
// Persisted so a restart re-hydrates worktreeDirs (the in-memory ctx grant
// used to die with the process and the same conversation lost write access to
// its own tree). Best-effort like the other metadata helpers: a DB failure
// must never break tool execution or tree creation.
export function addSessionWorktree(sessionId: string, treePath: string): void {
  if (!sessionId || !treePath) return
  try {
    getDb().prepare('INSERT OR IGNORE INTO session_worktrees (session_id, path) VALUES (?, ?)').run(sessionId, treePath)
  } catch (err) {
    console.warn('[worktree] failed to persist session worktree grant:', err)
  }
}

export function listSessionWorktrees(sessionId: string): string[] {
  try {
    const rows = getDb().prepare('SELECT path FROM session_worktrees WHERE session_id = ?').all(sessionId) as Array<{ path: string }>
    return rows.map((r) => r.path).filter(Boolean)
  } catch {
    return []
  }
}

/** Drop a tree path from every session's persisted grants (called after the
 *  user removes the tree; both lexical and realpath spellings may be stored). */
export function removeSessionWorktreePath(treePath: string): void {
  if (!treePath) return
  try {
    getDb().prepare('DELETE FROM session_worktrees WHERE path = ?').run(treePath)
  } catch { /* best-effort cleanup */ }
}

/** One-time repair (2026-09-17): the positional stub-insert in
 *  setConversationProject bound the project id into `type` and 'normal' into
 *  `project_id`, so every project-mode conversation whose row it stubbed fell
 *  out of every type='normal' surface (sidebar lists, search, the memory
 *  pipeline) and bound to no project. The swap is unambiguous — 'normal' is a
 *  conversation type, never a project id ('default' / proj_*) — so put the
 *  columns back. Idempotent: the predicate only matches poisoned rows. */
export function repairSwappedProjectBindings(): void {
  const r = getDb()
    .prepare("UPDATE conversations SET project_id = type, type = 'normal' WHERE project_id = 'normal' AND type <> 'normal'")
    .run()
  if (r.changes > 0) console.log(`[DB] repaired ${r.changes} conversation row(s) with a swapped project binding`)
}

/** Delete a conversation together with the content rows it owns.
 *
 * Every caller means「会话连同其内容」— the sidebar delete, the retention
 * cleanup, a project's removal and the form-assist discard all say so in their
 * own comments — and an orphaned row is not merely dead weight: `messages.id`
 * is a global key whose OWNER is write-once (the message upsert never rewrites
 * `conversation_id`, see saveConversationInner), so a surviving row swallows a
 * later message that reuses its id. `token_usage` is deliberately left alone —
 * those tokens were really spent, and the usage ledger is not per-conversation. */
export function deleteConversation(id: string): void {
  const database = getDb()
  database.transaction(() => {
    database.prepare('DELETE FROM session_worktrees WHERE session_id = ?').run(id)
    database.prepare('DELETE FROM tool_results WHERE conversation_id = ?').run(id)
    database.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    database.prepare('DELETE FROM conversations WHERE id = ?').run(id)
    database.prepare('DELETE FROM background_tasks WHERE root_conversation_id = ? OR sub_conversation_id = ?').run(id, id)
  })()
  try { cleanupOrphanForkSeeds() } catch { /* orphan sweep is best-effort here; startup sweep retries */ }
  // Baseline files are preview-only and best-effort: hard-delete / purge drops
  // them with the row; soft delete keeps them for the undo window. The
  // persisted session file-change ledger follows the same lifecycle.
  void clearConversationTaskBaselines(id)
  void clearSessionFileChanges(id)
}

// ── 软删除（2026-12-12 Nielsen 审查 P0-2）──
// 删除不再立即毁掉数据：CONVERSATION_DELETE 打 deleted_at 标记，行与消息原地
// 保留——所有面向用户的列表/搜索按 deleted_at IS NULL 过滤（见各查询），
// 撤销 = 清回 NULL；行与 minted 工作区目录的真删收敛到
// purgeExpiredDeletedConversations（conversation-workspace.ts，启动+唤醒各一次）。
// 主进程内部删除（项目删除、表单助手生命周期）保持硬删：它们有自己的确认契约，
// 且这些行不该在保留期里被搜索/恢复通道捞回来。

/** Soft delete: stamp deleted_at. False = row absent or ALREADY soft-deleted
 *  (a double delete must not refresh the stamp — the undo window counts from
 *  the first delete, not the last click). */
export function softDeleteConversation(id: string): boolean {
  const r = getDb()
    .prepare('UPDATE conversations SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL')
    .run(new Date().toISOString(), id)
  if (r.changes > 0) clearBackgroundTasksForConversation(id)
  return r.changes > 0
}

/** Undo the soft delete. False = no soft-deleted row with this id (already
 *  purged — the caller reports 「已超保留期」 honestly). */
export function restoreConversation(id: string): boolean {
  const r = getDb()
    .prepare('UPDATE conversations SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL')
    .run(id)
  return r.changes > 0
}

// ── Fork（消息级分叉，2026-12-13）──
// 「从这条消息继续」的最小实现：把 [0..upToMessageId] 复制进一条全新的会话，
// 源会话一个字节都不动。三条硬约束：
//   1. messages.id 是全局 PK，tool_results.ref_id 又由消息 id 派生——两者都必须
//      重铸，并同步重写 content_blocks 里 tool_result 块的 tool_result_id 引用，
//      否则分叉要么撞主键，要么让工具结果永远指向源会话的行；
//   2. workspace_dir 原样共享（文件语境跟随就是分叉的意义）——删除守卫见
//      conversation-workspace.ts 的共享引用检查；
//   3. 只复制前缀消息，且「计费从零开始」必须贯穿到全量保存：last_compaction /
//      plan / token_usage 不带，消息行上的计费三列（input/output/cached_tokens）
//      与 compressed_ids 也置空——全量保存会按消息计费列重播计费行
//      （saveConversationInner），列不清空＝分叉历史在用量统计里翻倍
//      （2026-12-17 实锤）；compressed_ids 引用源会话的消息 id，随行只会悬空。
//      history_summary 仅当 frontier 也在前缀内才带，且 frontier 必须重映射到
//      新消息 id——带一份指错的摘要比没有更糟；
//   4. 切割点做边界修补（2026-12-17）：前缀可能停在工具交换中间——尾部
//      assistant 的 tool_use 能配对的「纯 tool_result」后随消息并入（模型动作
//      与结果成对进分叉），仍悬空的（源会话被打断、结果从未落库）剥块、剥空的
//      消息整条丢弃。否则分叉继承悬空 tool_use，下次请求被
//      adapter.reconcileMessages 合成「失败回执」，转写凭空多出一条假错误。
export function forkConversation(
  sourceId: string,
  upToMessageId: string,
  title?: string
): ConversationForkResult | null {
  const database = getDb()
  const source = database.prepare(
    `SELECT title, type, project_id, workspace_dir, approval_mode, profile_id, plan_mode, work_mode,
            summary, keywords, history_summary, history_summary_frontier, fork_seed_id
       FROM conversations WHERE id = ? AND deleted_at IS NULL`
  ).get(sourceId) as {
    title: string; type: string; project_id: string | null; workspace_dir: string | null
    approval_mode: string | null; profile_id: string | null; plan_mode: number | null
    work_mode: string | null
    summary: string | null; keywords: string | null
    history_summary: string | null; history_summary_frontier: string | null
    fork_seed_id: string | null
  } | undefined
  if (!source) return null

  type ForkSourceRow = {
    id: string; role: string; content: string; content_blocks: string | null
    created_at: string; liked: number | null; favorited: number | null; processing_ms: number | null
    input_tokens: number | null; output_tokens: number | null; cached_tokens: number | null
    auto_summary: number | null; compressed_ids: string | null
  }
  const ownRows = database.prepare(
    `SELECT id, role, content, content_blocks, created_at, liked, favorited, processing_ms,
            input_tokens, output_tokens, cached_tokens, auto_summary, compressed_ids
       FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC`
  ).all(sourceId) as ForkSourceRow[]
  // Compose inherited seed prefix (if any) ahead of the own tail. The copy loop
  // below re-mints message ids and tool_result refs either way, so a seeded
  // child forks exactly like a normal conversation.
  const seedRows: ForkSourceRow[] = source.fork_seed_id
    ? composedSeedMessages(source.fork_seed_id).map((m) => ({
        id: m.id, role: m.role, content: m.content,
        content_blocks: m.contentBlocks ? JSON.stringify(m.contentBlocks) : null,
        created_at: m.createdAt, liked: m.liked ? 1 : 0, favorited: m.favorited ? 1 : 0,
        processing_ms: m.processingMs ?? null, input_tokens: null, output_tokens: null,
        cached_tokens: null, auto_summary: 0, compressed_ids: null,
      }))
    : []
  const rows: ForkSourceRow[] = [...seedRows, ...ownRows]
  const cut = rows.findIndex((r) => r.id === upToMessageId)
  if (cut === -1) return null

  // Blocks parse once up front: the boundary repair below and the copy loop's
  // tool_result rewrite read the same parse. Malformed / non-array JSON maps to
  // null and the row is copied verbatim (the renderer tolerates it; no such
  // row is produced by any writer).
  const blocksOf = new Map<string, ContentBlock[] | null>()
  for (const m of rows) {
    if (!m.content_blocks) { blocksOf.set(m.id, null); continue }
    try {
      const parsed: unknown = JSON.parse(m.content_blocks)
      blocksOf.set(m.id, Array.isArray(parsed) ? (parsed as ContentBlock[]) : null)
    } catch {
      blocksOf.set(m.id, null)
    }
  }

  let kept = rows.slice(0, cut + 1)

  // ── 边界修补（2026-12-17）：前缀切割可能停在工具交换中间 ──
  // 尾部 assistant 消息带 tool_use 而结果落在后一条 user 伪消息里时：能配对的
  // 「纯 tool_result」消息一并纳入（模型动作与结果必须成对进分叉）；一混用户
  // 文本就停——之后的语境不属于这个分叉点。仍悬空的调用剥块，剥空的整条丢弃。
  const resolved = new Set<string>()
  const scanResults = (blocks: ContentBlock[] | null): void => {
    if (!blocks) return
    for (const b of blocks) {
      if (b.type === 'tool_result') resolved.add((b as ToolResultBlock).tool_use_id)
    }
  }
  for (const m of kept) scanResults(blocksOf.get(m.id) ?? null)
  let cursor = cut + 1
  while (cursor < rows.length) {
    const nextRow = rows[cursor]
    const blocks = blocksOf.get(nextRow.id) ?? null
    const pureResults = nextRow.role === 'user' && !!blocks && blocks.length > 0
      && blocks.every((b) => b.type === 'tool_result')
    if (!pureResults) break
    if (!blocks!.some((b) => b.type === 'tool_result' && !resolved.has((b as ToolResultBlock).tool_use_id))) break
    kept.push(nextRow)
    scanResults(blocks)
    cursor++
  }
  kept = kept.filter((m) => {
    const blocks = blocksOf.get(m.id)
    if (!blocks) return true
    const filtered = blocks.filter((b) => !(b.type === 'tool_use' && !resolved.has((b as ToolUseBlock).id)))
    if (filtered.length === 0) return false
    if (filtered.length !== blocks.length) blocksOf.set(m.id, filtered)
    return true
  })

  const now = new Date().toISOString()
  // conv_<yyyyMMddHHmmss>，同秒再分叉加 -2/-3 —— 形态与渲染端铸造的会话 id
  // 同族（deriveConvType 认前缀，type='normal' 仍进聊天列表）。
  const ts = now.replace(/[-:.TZ]/g, '').slice(0, 14)
  let newId = `conv_${ts}`
  for (let n = 2; database.prepare('SELECT 1 FROM conversations WHERE id = ?').get(newId) && n < 100; n++) {
    newId = `conv_${ts}-${n}`
  }
  const finalTitle = title || source.title

  // Message ids are minted per message (global PK). The frontier remap reads the
  // SAME map the inserts use, so the summary can never reference an id that was
  // not copied.
  const newIdOf = new Map<string, string>()
  for (const m of kept) {
    newIdOf.set(m.id, `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`)
  }
  const mappedFrontier = source.history_summary_frontier
    ? newIdOf.get(source.history_summary_frontier) ?? null
    : null
  const keepSummary = Boolean(source.history_summary && mappedFrontier)

  const readToolResult = database.prepare('SELECT content, is_error, tool_name FROM tool_results WHERE ref_id = ?')
  const insertToolResult = database.prepare(
    'INSERT OR REPLACE INTO tool_results (ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error, tool_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  )
  // 计费三列（input/output/cached_tokens）与 compressed_ids 有意不在列清单里：
  // 分叉的计费从零开始，而全量保存会按消息上的计费列重播计费行
  // （saveConversationInner）——列不清空＝分叉历史在用量统计里翻倍；
  // compressed_ids 引用源会话的消息 id，置空（字段已无生产者）。
  const insertMsg = database.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, content_blocks, created_at, liked, favorited, processing_ms, auto_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )

  database.transaction(() => {
    database.prepare(
      `INSERT INTO conversations
         (id, title, type, project_id, workspace_dir, approval_mode, profile_id, plan_mode, work_mode,
          summary, keywords, history_summary, history_summary_frontier, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId, finalTitle, source.type, source.project_id, source.workspace_dir,
      source.approval_mode, source.profile_id, source.plan_mode ?? 0, toWorkMode(source.work_mode),
      source.summary, source.keywords,
      keepSummary ? source.history_summary : null,
      keepSummary ? mappedFrontier : null,
      now, now
    )

    for (const m of kept) {
      const newMsgId = newIdOf.get(m.id)!
      let blocksJson = m.content_blocks
      const blocks = blocksOf.get(m.id)
      if (blocks) {
        let rewritten = false
        const nextBlocks = blocks.map((b, idx) => {
          if (b.type !== 'tool_result') return b
          const tr = b as ToolResultBlock
          const oldRef = tr.tool_result_id
          const newRef = `${newMsgId}_${tr.tool_use_id}`
          const data = oldRef ? readToolResult.get(oldRef) as { content: string; is_error: number; tool_name: string | null } | undefined : undefined
          if (data) {
            insertToolResult.run(newRef, newId, newMsgId, idx, tr.tool_use_id, data.content, data.is_error, data.tool_name ?? null)
          } else if (typeof tr.content === 'string' && tr.content.length > 0) {
            // Seed-composed rows carry tool result content inline (wire shape);
            // materialize it into tool_results under the new ref.
            insertToolResult.run(newRef, newId, newMsgId, idx, tr.tool_use_id, tr.content, tr.is_error ? 1 : 0, null)
          } else if (Array.isArray((b as { content?: unknown }).content)) {
            insertToolResult.run(newRef, newId, newMsgId, idx, tr.tool_use_id, JSON.stringify((b as { content: unknown }).content), tr.is_error ? 1 : 0, null)
          }
          rewritten = true
          return { ...tr, tool_result_id: newRef, content: '' }
        })
        if (rewritten) blocksJson = JSON.stringify(nextBlocks)
      }
      insertMsg.run(
        newMsgId, newId, m.role, m.content, blocksJson, m.created_at,
        m.liked ?? 0, m.favorited ?? 0, m.processing_ms, m.auto_summary ?? 0
      )
    }
  })()

  invalidateUsageReport()
  return {
    id: newId,
    title: finalTitle,
    createdAt: now,
    updatedAt: now,
    messageCount: kept.length,
    projectId: source.project_id || undefined,
    workspaceDir: source.workspace_dir || undefined,
  }
}

/** Ids of unpinned conversations last updated before the retention window —
 *  the candidates for 对话管理's 最长保留时长 cleanup. Pinned conversations are
 *  never expired; callers decide which of these are safe to delete (a live
 *  session's row is excluded by the caller, which knows what is running). */
export function listExpiredConversationIds(retentionDays: number, limit = 500): string[] {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return []
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString()
  const rows = getDb()
    .prepare("SELECT id FROM conversations WHERE type = 'normal' AND (pinned IS NULL OR pinned = 0) AND deleted_at IS NULL AND updated_at < ? ORDER BY updated_at ASC LIMIT ?")
    .all(cutoff, limit) as Array<{ id: string }>
  return rows.map((r) => r.id)
}

/** One-shot data migration: routine-run conversations persisted before routine
 *  conversations got their own type were stamped 'normal' and surfaced in the
 *  user's chat list. Re-type them so they live only behind the routine center.
 *  Idempotent — safe to call on every startup. */
export function migrateRoutineConversationTypes(): void {
  getDb()
    .prepare("UPDATE conversations SET type = 'routine' WHERE type = 'normal' AND id LIKE 'routine\\_%' ESCAPE '\\'")
    .run()
}

// ── Conversation metadata ──

export function updateConversationTitle(id: string, title: string): void {
  getDb()
    .prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?')
    .run(title, new Date().toISOString(), id)
}

export function updateConversationSummary(id: string, summary: string): void {
  getDb()
    .prepare('UPDATE conversations SET summary = ? WHERE id = ?')
    .run(summary, id)
}

export function updateConversationKeywords(id: string, keywords: string): void {
  getDb()
    .prepare('UPDATE conversations SET keywords = ? WHERE id = ?')
    .run(keywords, id)
}

export function getConversationExtractedMsgCount(id: string): number {
  const row = getDb()
    .prepare('SELECT extracted_msg_count FROM conversations WHERE id = ?')
    .get(id) as { extracted_msg_count: number } | undefined
  return row?.extracted_msg_count ?? 0
}

export function updateConversationExtractedMsgCount(id: string, count: number): void {
  getDb()
    .prepare('UPDATE conversations SET extracted_msg_count = ? WHERE id = ?')
    .run(count, id)
}

export function getConversationExperienceExtractedCount(id: string): number {
  const row = getDb()
    .prepare('SELECT experience_extracted_count FROM conversations WHERE id = ?')
    .get(id) as { experience_extracted_count: number } | undefined
  return row?.experience_extracted_count ?? 0
}

export function updateConversationExperienceExtractedCount(id: string, count: number): void {
  getDb()
    .prepare('UPDATE conversations SET experience_extracted_count = ? WHERE id = ?')
    .run(count, id)
}

export function updateConversationPinned(id: string, pinned: boolean): void {
  getDb()
    .prepare('UPDATE conversations SET pinned = ?, updated_at = ? WHERE id = ?')
    .run(pinned ? 1 : 0, new Date().toISOString(), id)
}

export function touchConversation(id: string): void {
  getDb()
    .prepare('UPDATE conversations SET updated_at = ? WHERE id = ?')
    .run(new Date().toISOString(), id)
}

export function saveConversationPlan(id: string, planJson: string | null): void {
  getDb()
    .prepare('UPDATE conversations SET plan_json = ? WHERE id = ?')
    .run(planJson, id)
}

export function getConversationPlan(id: string): string | null {
  const row = getDb()
    .prepare('SELECT plan_json FROM conversations WHERE id = ?')
    .get(id) as { plan_json: string | null } | undefined
  return row?.plan_json ?? null
}

/**
 * Load a conversation with full tool_result content filled from tool_results table.
 * Called when continuing a conversation (AgentEngine needs full content).
 *
 * `maxContentLength` caps each restored tool_result's content — the deliverables
 * BFS hydrates child sessions only to derive rows (pairing, is_error, paths) and
 * never reads the bodies, so it passes a cap instead of pulling every 200KB
 * output across the IPC into the renderer heap (PLAN-long-task-perf M3-T3).
 * The cap is applied IN SQL (`substr`): the full content lives ONLY in this
 * table (sanitizeToolResults blanks the inline copy on save), so a child full
 * of whole-file `read` results must not cost the files — reading them in full
 * and slicing after was the load freeze behind 11-wide spawn batches (0.4.1
 * report). Callers that need the full text (continuing a conversation) omit
 * the param and get byte-identical behaviour.
 */
export function hydrateConversation(id: string, maxContentLength?: number): Conversation | null {
  const conv = getConversation(id)
  if (!conv) return null
  // 压缩事实随 hydrate 一并带回（2026-12-05）：环形浮窗的「压缩策略」行是
  // 会话级累计值（执行次数 + 累计释放量），冷打开时必须从库里恢复，否则
  // 重启即归零。只读——写入仍只在 setLastCompaction（onCompaction 路径）。
  const lastCompaction = getLastCompaction(id)
  if (lastCompaction) conv.lastCompaction = lastCompaction

  const database = getDb()
  const rows = (maxContentLength != null
    ? database.prepare(
        'SELECT ref_id, substr(content, 1, ?) AS content, is_error FROM tool_results WHERE conversation_id = ?'
      ).all(maxContentLength, id)
    : database.prepare(
        'SELECT ref_id, content, is_error FROM tool_results WHERE conversation_id = ?'
      ).all(id)) as Array<{ ref_id: string; content: string; is_error: number }>

  const resultMap = new Map<string, { content: string; isError: number }>()
  for (const r of rows) resultMap.set(r.ref_id, { content: r.content, isError: r.is_error })

  for (const msg of conv.messages) {
    if (!msg.contentBlocks) continue
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result' && block.tool_result_id) {
        const data = resultMap.get(block.tool_result_id)
        if (data) {
          block.content = maxContentLength != null && data.content.length > maxContentLength
            ? data.content.slice(0, maxContentLength)
            : data.content
          block.is_error = data.isError === 1
        }
      }
    }
  }

  return conv
}

/**
 * Atomically delete a set of message IDs and insert replacement messages.
 */
export function replaceMessagesAtomic(
  deletes: string[],
  inserts: Array<{
    id: string; conversation_id: string; role: string; content: string;
    content_blocks: string | null; created_at: string;
    auto_summary: number; compressed_ids: string | null
  }>
): void {
  if (deletes.length === 0 && inserts.length === 0) return
  const database = getDb()
  const delStmt = database.prepare('DELETE FROM messages WHERE id = ?')
  // tool_results has no FK on message_id, so deleting a message without this
  // would leave its tool_result rows orphaned and unreachable forever.
  const delTrStmt = database.prepare('DELETE FROM tool_results WHERE message_id = ?')
  const insStmt = database.prepare(
    `INSERT INTO messages (id, conversation_id, role, content, content_blocks, created_at, auto_summary, compressed_ids)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  )
  database.transaction(() => {
    for (const id of deletes) { delStmt.run(id); delTrStmt.run(id) }
    for (const m of inserts) insStmt.run(m.id, m.conversation_id, m.role, m.content, m.content_blocks, m.created_at, m.auto_summary, m.compressed_ids)
  })()
}

/** Look up tool_result content by ref_id from the tool_results table. */
export function getToolResultsByIds(ids: string[]): Array<{
  ref_id: string; conversation_id: string; message_id: string
  block_index: number; tool_use_id: string; content: string; is_error: number
}> {
  if (ids.length === 0) return []
  const placeholders = ids.map(() => '?').join(',')
  return getDb().prepare(
    `SELECT ref_id, conversation_id, message_id, block_index, tool_use_id, content, is_error
     FROM tool_results WHERE ref_id IN (${placeholders})`
  ).all(...ids) as Array<{
    ref_id: string; conversation_id: string; message_id: string
    block_index: number; tool_use_id: string; content: string; is_error: number
  }>
}

export interface ToolResultSearchFilters {
  /** Keywords matched against the archived content (whitespace = AND terms). */
  query?: string
  /** Path substring matched against the archived content (read results carry `Path: …`). */
  path?: string
  /** Exact tool name (e.g. `read`, `exec`, `edit`). */
  tool?: string
  limit?: number
}

export interface ToolResultSearchRow {
  ref_id: string
  tool_name: string | null
  is_error: number
  content: string
}

/** Keyword / path / tool-name search over one conversation's archived tool results
 *  (2026-12-20 压缩取证断层): the old lookup only accepted verbatim ref ids, so
 *  a model that lost the id after compaction re-ran the call instead of
 *  retrieving it. Scoped to a single conversation on purpose — archived
 *  results are session evidence, never cross-session recall. */
export function searchToolResults(conversationId: string, filters: ToolResultSearchFilters): ToolResultSearchRow[] {
  if (!conversationId) return []
  const database = getDb()
  const clauses: string[] = ['conversation_id = ?']
  const args: unknown[] = [conversationId]
  const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&')
  const terms = String(filters.query ?? '').trim().split(/\s+/).filter(Boolean)
  for (const term of terms) {
    clauses.push("content LIKE ? ESCAPE '\\'")
    args.push(`%${escapeLike(term)}%`)
  }
  const pathFilter = String(filters.path ?? '').trim()
  if (pathFilter) {
    clauses.push("content LIKE ? ESCAPE '\\'")
    args.push(`%${escapeLike(pathFilter)}%`)
  }
  const tool = String(filters.tool ?? '').trim()
  if (tool) {
    clauses.push('LOWER(COALESCE(tool_name, \'\')) = LOWER(?)')
    args.push(tool)
  }
  const limit = Math.max(1, Math.min(50, Math.floor(Number(filters.limit) || 10)))
  // Snippet centres on the first keyword when present so the matched region
  // is visible even in huge archived outputs; the full text stays reachable
  // through getToolResultsByIds(ref_id).
  const firstTerm = terms[0] ?? ''
  const snippetExpr = firstTerm
    ? "CASE WHEN instr(lower(content), lower(?)) > 0 THEN substr(content, max(1, instr(lower(content), lower(?)) - 200), 900) ELSE substr(content, 1, 900) END"
    : 'substr(content, 1, 900)'
  const selectArgs = firstTerm ? [firstTerm, firstTerm] : []
  const rows = database.prepare(
    `SELECT ref_id, tool_name, is_error, ${snippetExpr} AS content
     FROM tool_results
     WHERE ${clauses.join(' AND ')}
     ORDER BY rowid DESC
     LIMIT ?`
  ).all(...selectArgs, ...args, limit) as ToolResultSearchRow[]
  return rows
}

/** 定时清扫候选（PLAN-memory-wiki M2c）：有未提取增量且文本消息数 ≥ minTextMessages、
 *  30 分钟内不活跃的普通会话。2026-12-19 对齐提取游标口径：SQL 直接数「含 text 块的
 *  user/assistant 消息」（与 MemoryManager.toTextMessages / 游标同一单位），并在 SQL
 *  里排除已提取到末尾的行——旧实现按全部消息计数，工具消息多的会话会永远占住窗口。 */
export function listMemorySweepCandidates(beforeIso: string, limit: number, minTextMessages = 0): Array<{ id: string; extractedMsgCount: number; msgCount: number }> {
  const database = getDb()
  return database.prepare(`
    WITH text_counts AS (
      SELECT c.id AS id, c.extracted_msg_count AS extractedMsgCount, c.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM messages m
          WHERE m.conversation_id = c.id
            AND m.role IN ('user', 'assistant')
            AND (CASE WHEN json_valid(m.content_blocks) THEN EXISTS (
                  SELECT 1 FROM json_each(m.content_blocks) je
                  WHERE json_extract(je.value, '$.type') = 'text'
                ) ELSE 0 END)) AS msgCount
      FROM conversations c
      WHERE c.type = 'normal'
      AND c.deleted_at IS NULL
      AND c.updated_at <= ?
    )
    SELECT id, extractedMsgCount, msgCount
    FROM text_counts
    WHERE extractedMsgCount < msgCount
      AND msgCount >= ?
    ORDER BY updatedAt DESC
    LIMIT ?
  `).all(beforeIso, minTextMessages, limit) as Array<{ id: string; extractedMsgCount: number; msgCount: number }>
}

export function listConversationsForMemory(opts: {
  afterTime?: string; beforeTime?: string; limit?: number
}): Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }> {
  const database = getDb()
  const conditions: string[] = []
  const params: unknown[] = []

  if (opts.afterTime) { conditions.push('updated_at > ?'); params.push(opts.afterTime) }
  if (opts.beforeTime) { conditions.push('updated_at < ?'); params.push(opts.beforeTime) }

  conditions.push("type = 'normal'")
  // 软删除的行对记忆提取管线也不存在（2026-12-12）：撤销窗里的会话不该被
  // 后台 sweep 捞走增量。
  conditions.push('deleted_at IS NULL')
  const where = 'WHERE ' + conditions.join(' AND ')
  const order = opts.beforeTime && !opts.afterTime ? 'DESC' : 'ASC'
  const limit = opts.limit ? `LIMIT ${opts.limit}` : ''

  return database.prepare(
    `SELECT id, title, summary, keywords, updated_at FROM conversations ${where} ORDER BY updated_at ${order} ${limit}`
  ).all(...params) as Array<{ id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string }>
}

/**
 * Search conversations by keyword in title, summary, and keywords fields.
 * 切词 OR + 命中数粗排（2026-10-28 recall 零命中修复）：旧实现把整串 query 当一个
 * 连续子串去 LIKE——多词查询等价短语匹配，比 AND 更严，是 recall「换词序结果翻转、
 * 零命中无线索」的主因。needle 与 memory 源同一匹配栈（buildSearchNeedles.likeNeedles：
 * ≥2 字符、CJK 长串滑窗二元组、小写、16 帽；SQLite LIKE 对 ASCII 天然不区分大小写）；
 * OR 保召回，matchScore = 命中 needle 数把多词齐中的行排前（对齐 memory 源
 * 「bm25 精排在前、兜底恒后」的分工）。表小（短文本列），全表扫描仍快。
 */
export function searchConversationsByKeyword(
  query: string, limit = 20,
  dateFilter?: { createdAfter?: string; createdBefore?: string; updatedAfter?: string; updatedBefore?: string }
): Array<{
  id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string
}> {
  const database = getDb()
  const needles = buildSearchNeedles(query).likeNeedles
  if (needles.length === 0) return []
  const pats = needles.map((n) => `%${escapeLikePattern(n)}%`)
  // COALESCE 是 NULL 毒化护栏（探针 page 实测）：summary/keywords 可空，
  // `NULL LIKE …` 得 NULL 而非 0——某个词在可空列上不命中就把整个求和拖成 NULL，
  // 排序沉底。逐项收口成严格 0/1，WHERE 侧语义不变（NULL 本就不通过）。
  const likeTerm = `COALESCE(title LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\', 0)`
  const terms = needles.map(() => likeTerm)
  const conditions: string[] = [`type = 'normal' AND (${terms.join(' OR ')})`, 'deleted_at IS NULL', hostedOriginExclusion(),
    // Same zero-message rule as the list (2026-11-04): a 新对话 stub has nothing
    // to open, so a keyword hit on it must not reintroduce it through 搜索中心.
    'EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = conversations.id)']
  // 每个 term 的 title/summary/keywords 各一个 ?，占位符按文本序绑定——参数必须
  // 逐 term 展开成 pat×3 连排；若按 pats 整组 spread 重复，会把不同词轮流塞进
  // 同一 term 的三个字段位（探针实测把单词行抬成多词分）。SELECT（matchScore）与
  // WHERE 各一份，再接托管 origin 排除（WHERE 里 OR terms 之后）、dateFilter、limit。
  const clausePats = pats.flatMap((p) => [p, p, p])
  const params: unknown[] = [...clausePats, ...clausePats, ...HOSTED_ORIGINS]

  if (dateFilter) {
    if (dateFilter.createdAfter) { conditions.push('created_at >= ?'); params.push(dateFilter.createdAfter) }
    if (dateFilter.createdBefore) { conditions.push('created_at < ?'); params.push(dateFilter.createdBefore) }
    if (dateFilter.updatedAfter) { conditions.push('updated_at >= ?'); params.push(dateFilter.updatedAfter) }
    if (dateFilter.updatedBefore) { conditions.push('updated_at < ?'); params.push(dateFilter.updatedBefore) }
  }

  params.push(limit)
  return database.prepare(
    `SELECT id, title, summary, keywords, updatedAt FROM (
       SELECT id, title, summary, keywords, updated_at AS updatedAt,
         ${terms.join(' + ')} AS matchScore
       FROM conversations
       WHERE ${conditions.join(' AND ')}
     )
     ORDER BY matchScore DESC, updatedAt DESC
     LIMIT ?`
  ).all(...params) as Array<{
    id: string; title: string; summary: string | null; keywords: string | null; updatedAt: string
  }>
}

/**
 * Search message bodies, for the search center's message group. LIKE over
 * messages.content — same full-scan trade-off as the conversation keyword search,
 * and the same type filter so canvas/spawn transcripts stay out of results.
 * Each hit carries a one-line snippet around the match.
 */
export function searchMessagesByKeyword(
  query: string, limit = 20
): Array<{
  conversationId: string; conversationTitle: string; role: 'user' | 'assistant'; snippet: string; createdAt: string
}> {
  const rows = getDb().prepare(
    `SELECT m.conversation_id AS conversationId, c.title AS conversationTitle,
            m.role, m.content, m.created_at AS createdAt
     FROM messages m
     JOIN conversations c ON c.id = m.conversation_id
     WHERE c.type = 'normal' AND c.deleted_at IS NULL AND ${hostedOriginExclusion('c')} AND m.content LIKE ?
     ORDER BY m.created_at DESC
     LIMIT ?`
  ).all(...HOSTED_ORIGINS, `%${query}%`, limit) as Array<{
    conversationId: string; conversationTitle: string; role: 'user' | 'assistant'; content: string; createdAt: string
  }>

  return rows.map(({ content, ...row }) => ({ ...row, snippet: extractSnippet(content, query) }))
}

/** Longest preview the welcome page renders; keeps IPC payloads small. */
const LAST_USER_MESSAGE_MAX = 300

/**
 * Text of the user's most recent input in a conversation — what the welcome
 * page echoes back as "you last said …". Tool results are also persisted under
 * role 'user' with empty content, so rows without text are skipped; assistant
 * replies are skipped on purpose: the user's own words are the anchor for
 * resuming.
 */
export function getConversationLastUserMessage(id: string): string | null {
  const row = getDb().prepare(
    `SELECT content FROM messages
     WHERE conversation_id = ? AND role = 'user' AND TRIM(COALESCE(content, '')) <> ''
     ORDER BY created_at DESC
     LIMIT 1`
  ).get(id) as { content: string } | undefined
  const text = row?.content?.trim()
  return text ? text.slice(0, LAST_USER_MESSAGE_MAX) : null
}
