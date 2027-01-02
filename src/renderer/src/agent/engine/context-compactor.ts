/**
 * Context compaction pipeline (PLAN-0.3.5 extract, epoch refactor 2026-11-21):
 * extracted from AgentEngine so the state machine stays under the class-size
 * budget. Owns the history-summary cache and the frozen epoch base: one
 * price > T decision triggers one directed cut (drop synthetics → nano →
 * stale-thinking → light → hard → summary), then the base stays byte-identical
 * until the next cut. Operates on API-copy message arrays only — never touches
 * the engine's live messages (deps.getMessages supplies the live list for
 * token estimation).
 */
import type { AgentMessage, ContentBlock, ToolResultBlock, TextBlock, ToolUseBlock } from '../../types/agent'
import type { CompactionBands, CompactionEvent } from '../../../../shared/agent-protocol/payloads'
import { contextTokensOf, copyTokensOf, estimateMessagesTokens, estimateTextTokens, IMAGE_BLOCK_TOKEN_ESTIMATE } from './context-estimate'
import { regroupToolResults } from '../../llm/regroup-tool-results'
import { elideTodoWritePairs } from '../../llm/elide-todo-pairs'
import { stripToolResultImages } from '../strip-tool-results'
import { floorLineOf } from './window-budget'
// ── Epoch: ONE trigger + a frozen base (PLAN-compaction-fit-line) ──────
// The four old gates (nano fit / thinking strip / light / hard) each decided
// on their OWN ratio line, so any request crossing ANY of them rewrote a slice
// of the head — and a rewritten head invalidates every cached byte behind it.
// The session-level hit rate is governed by exactly two numbers: how often the
// head moves, and how much survives each move. The copy is therefore FROZEN
// between cuts (`epochBase`, materialized bytes) and no request below the
// trigger line touches a single byte.
//
// ONE trigger line, computed by the ENGINE (`fitLineOf`: `price > y − ask −
// EPOCH_TRIGGER_PAD`). The compactor never derives the ask itself — one
// casting point (D11) — it only receives `triggerTokens` with a cut request.
//
// ONE landing: the demotion ladder runs on EVERY cut —
//
//   thinking strip → nano → images → light → hard (→ summary)
//
// and each step runs only while the copy still prices above `targetTokens`
// (the floor, `floorLineOf(y)`); the ladder stops as soon as the floor is
// reached or a step runs dry (PLAN-compaction-bands D1/D2/D3). There is no
// shallow/deep split and no upgrade gate: the trigger decides WHEN to cut, the
// floor decides HOW FAR. Depth is free per cut (one cache wave regardless of
// how many blocks the wave rewrites — measured 2026-12-05: the re-bill starts
// at the oldest changed block and covers the whole tail), frequency is what
// costs; one floor-landing cut per trigger is the mechanism. The retired δ/Δ
// constants tuned the wave period against the trigger line and left the
// dominant material (tool_use arguments) untouched — see the plan for the
// measured composition.
//
// `y` is the provider's TOTAL window. `contextTokensOf` survives only as a
// backstop reader (provider-400 recast, emergencyTruncate, the final hard
// insurance).

/** What one directed cut did — the request path turns this into the epoch log
 *  line and the compaction event. */
export interface DirectCutResult {
  /** The new copy (when `cut` is false: the priced copy, unchanged). */
  messages: AgentMessage[]
  /** Steps that actually fired, plus `epoch` when a new base materialized. */
  strategies: string[]
  cut: boolean
  /** The cut moved past the placeholder frontier (thinking / light / hard
   *  fired). Placeholder-only cuts leave the message list intact — kept for the
   *  diagnostics line and the compaction event. */
  deep: boolean
  priceBefore: number
  priceAfter: number
  targetTokens: number
  droppedMessages: number
  /** D14 observation: the ladder-only price BEFORE the compensation block was
   *  prepended (how much the steps alone removed). */
  tokensPostCut: number
  /** D14: the landing is still above the trigger line — the next request will
   *  cut again (a floor-unreachable copy, e.g. hard off with a huge text). */
  willRetriggerNextTurn: boolean
  /** D14: transcript messages kept after the ladder / removed by it. */
  keptMessages: number
  summarizedMessages: number
  /** D14: heuristic four-band split of the landed copy. */
  bands: CompactionBands
}
const SUMMARY_TEXT_CAP = 2000
const SUMMARY_INPUT_CAP = 40000
const SUMMARY_RESULT_CAP = 400
// The summary rides EVERY compensation block, and an extension may append a
// fresh region body on top of the cached text. That growth is bounded by
// SUMMARY_TEXT_CAP (the same 2K budget the plan's floor table allocates); the
// ladder must reserve it or the floor landing promise overshoots by the
// summary's whole weight (replay 20261206: 97.8K at a 92K floor). The D9
// consumer cap (3K chars) is a ceiling, not the expected body — reserving the
// full 3K over-cut every non-summary cut by a further 1K.
const SUMMARY_GROWTH_RESERVE_TOKENS = SUMMARY_TEXT_CAP
// The compensation block's own furniture (summary envelope + coverage line +
// the last-message seam) is not attributed to any single component above; the
// replay measured it at ~360 tokens. Keep a fixed half-K slack so the floor
// promise stays a promise instead of landing 0.6% over on a 60K window.
const COMPENSATION_SLACK_TOKENS = 512
// The dropped-tool reminder (PLAN-context-zcode-benchmarks P0; widened to ALL
// tools by PLAN-compaction-bands 4.8): at most this many archived calls ride
// one reminder line-list — a pointer message costs ~2-3K chars, where
// re-reading the files from disk costs a full tool round each and ZCode's
// inline re-injection (5 files / 50K tokens) spends window. Every line carries
// `tool_result_id` + a path/command summary; ≤50 tokens each by construction
// (see reminderPointerOf).
const DROPPED_READ_REMINDER_CAP = 20
// Forensic manifest carried INSIDE the history summary: beyond the 20-line
// reminder, a long coding session needs a durable inventory of every file it
// read and every failed call, so a compressed context never loses the
// "already read" map (the DeepSWE 6× `edit requires a prior read` episode
// began once dropped-read reminders overflowed). Reads cap wider than the
// reminder because paths are cheap; failures cap tighter and keep one error
// line. Both carry tool_result_id pointers so tool_result_search can fetch
// the full archived result by id OR by query/path/tool.
const FORENSIC_READ_CAP = 60
const FORENSIC_ERROR_CAP = 15
const FORENSIC_ERROR_LINE_MAX_CHARS = 160
// Per-line argument summary cap for the all-tool pointer list: long paths /
// commands / queries are shortened so 20 lines stay a few hundred tokens
// instead of re-importing the dropped region.
const REMINDER_ARG_MAX_CHARS = 80
// nano's placeholder prefixes — a result already carrying one IS its own
// retrieval pointer, so reminding about it would be pure duplication. The
// ⟨archived: …⟩ glyph (2026-10-26) is deliberately OUTSIDE the [tool_result_…]
// family: the old `[tool_result_id:` prefix sat one character family away from
// the `[tool_result_error]` failure marker, and a model reading a batch of
// placeholders misread them as eight failed calls (conv_20261026154702). The
// two bracket forms are kept as LEGACY prefixes so a placeholder minted by an
// older build still reads as archived after an upgrade mid-session.
const TOOL_RESULT_PLACEHOLDER_PREFIXES = ['⟨archived:', '[tool_result_id:', '[Tool Result:']
// Frontier-advance accrual line for the history-summary cache: a frontier that
// moved forward re-summarizes only once the pending slice behind the cached
// frontier is worth an LLM call. A cut drops a whole region at once, but the
// protected tail (the current ask and the shared hot-zone budget) can hand the
// SAME slice back on consecutive cuts, and a cut landing on top of a cached summary
// often uncovers only a few messages — below the line the cached text rides and
// the slice keeps accruing. This is the "not worth rewriting the prefix" bar
// (D6), not a rate limiter: at most one summary lands per epoch by construction.
// D12 叙事门槛：region 里 assistant 的**正文**字符数（thinking 是推导细节、
// tool_use/tool_result 有指针 + tool_result_search 兜底、user 文本已被 replay
// 逐字覆盖——三者都不进这个计数，口径与 narrativeCharsOf 严格同一份）达到此线
// 才值得一次 summary 电话。12K 体积线
// 退役——它量的是体积不是价值，30 个工具回合的管道行就能凑满。薄 slice 照常
// accrue（自愈：叙事在跨刀累积里涨到线，下一次电话全吸收，
// SUMMARY_ACCRUED_MESSAGES_CAP 是安全阀）。诚实代价：薄叙事深切的少量
// assistant 文本永久丢失（非归档），4K 以下是可接受的丢失量。
export const SUMMARY_NARRATIVE_MIN_CHARS = 4_000

// D9 批量门（PLAN-compaction-bands）：summary 住在头部，每刀重写 = 每刀全链重
// 计费。只在新丢区域攒到约 8K token（且通过叙事门槛）时才打 LLM；更小的切片
// 继续累积（回放与指针行仍逐刀补偿），下一次电话一次吸收。8K 是 200K 窗口的
// 刻度，小窗口按落点的 10% 缩放（下钳 2K），否则整个副本都不到 8K、摘要永远
// 不落地。manual 无条件打，tool + instruction 是模型付费的显式决定，同样无条件；
// overflow 跳过。
export const SUMMARY_BATCH_TOKENS = 8_000

/**
 * D12 的度量：region 里 assistant 的**正文**字符数。thinking 是推导细节、
 * tool_use/tool_result 有指针与 tool_result_search 兜底，user 文本已被 replay
 * 逐字覆盖（再摘要一遍是重复劳动）——只有 assistant 散文是 summary 的不可替代
 * 价值。这是刻意的「取简」实现：精确版要扣除 replay 覆盖的 user 文本，收益不抵
 * 复杂度。纯函数，探针与钉子直驱。
 */
export function narrativeCharsOf(messages: readonly AgentMessage[]): number {
  let total = 0
  for (const m of messages) {
    if (m.role !== 'assistant') continue
    for (const block of m.contentBlocks) {
      if (block.type === 'text') total += ((block as TextBlock).text ?? '').length
    }
  }
  return total
}
// Hard cap on the accrued-dropped carrier (see `droppedSinceSummary`). The
// region BUILDER caps at SUMMARY_INPUT_CAP chars anyway, so this only bounds
// memory; in practice absorption fires long before it (~12K chars of region
// text ≈ 30 tool cycles), and a list that reaches the cap means the dropped
// messages carry almost no summarizable text (thinking-only turns are elided
// by the wedge before they can ever be dropped).
const SUMMARY_ACCRUED_MESSAGES_CAP = 200
// The accumulated history-summary text is CAPPED, and past the cap it is
// ROLLED (re-summarized) rather than concatenated forever: the summary message
// is injected AFTER hardTruncate, so no pipeline layer ever compresses it and
// an uncapped cache linearly eats the window over a marathon session
// (review_20260929 低3). Sized to the same order as USER_REPLAY_BUDGET_TOKENS
// (10K tokens ≈ 20K CJK chars), so the whole compensation region (summary +
// replays) stays a few percent of a 200K window; a roll's input (cap + one
// extension) stays well under SUMMARY_INPUT_CAP. A roll that still comes back
// over the cap is accepted — looping would burn calls on a model that will
// not compress.
const HISTORY_SUMMARY_MAX_CHARS = 20_000
// Shared by hardTruncate and emergencyTruncate's keep-window walk.
const MIN_KEEP = 10
const MIN_USER_TURNS = 2
// emergencyTruncate's phase-2 trim: tool_result bodies become this many chars
// plus a tool_result_search pointer, oldest first, until the estimate fits.
const OVERFLOW_STRIP_PREFIX = 1500
// emergencyTruncate's phase-2c trigger (review_20261028 中4): a tool_use STRING
// parameter over this many chars is a candidate for elision. TOOL_PARAM_LIMITS
// lets write.content ride 500K chars into history — far past small windows —
// and once such a block sits in the protection window nothing below can touch
// it. Below the line the param is not the culprit and stays verbatim.
const OVERFLOW_TOOL_PARAM_CHARS = 20_000

// ── tool_use argument archival (PLAN-compaction-bands 4.4 / M4) ────────────
// write.content / edit.new_str / edit.diff over this many chars are replaced
// by a path + size + pointer in the API copy. The executed call's RESULT is
// untouched — only the argument echo goes; the written file is on disk (read
// recovers it), and the tool_result keeps the outcome. Deliberately narrow:
// exec scripts and search queries are NOT archived here (they have no disk
// counterpart worth a pointer; their results are the record).
export const TOOL_USE_ARG_ARCHIVE_CHARS = 3_000
// edit.old_str has no on-disk counterpart (the file already holds the NEW
// text), so its archive keeps a head segment for orientation — the plan's
// explicit loss note.
export const TOOL_USE_ARG_HEAD_CHARS = 200

// Token budget for replaying the dropped region's USER messages verbatim into
// the compacted copy (P0 of the 2026-09-23 gap analysis). The summary is a
// ~900-token structured paraphrase; the user's own words are the intent record
// and used to survive only inside it. Codex replays real user messages wholesale
// (COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000) and Claude Code's compact prompt
// reserves a dedicated "All User Messages" section — same judgement: user
// intent is the one thing a lossy summary must not own alone.
const USER_REPLAY_BUDGET_TOKENS = 10_000
// Post-turn prewarm used to open at a fixed 0.75 share of the window; it is
// now PREDICTIVE — it materializes the next base as soon as the copy crosses
// the trigger line T, i.e. exactly when the next request would cut, because a
// base minted "before it is needed" costs an idle LLM call where one minted at
// request time blocks the turn.
// Stale-thinking strip used to be latched behind a 0.5 usage line (a
// non-latched gate oscillated: strip shrank the wire below the line, thinking
// re-entered, reopen). Inside the floor-landing cut it runs unconditionally and
// first: reasoning blocks are pure re-derivation material, and stripping them
// is the cheapest way to close the gap to the floor.

// The task contract (PLAN-compaction-bands 4.9 / M5): the FIRST user message's
// head is pinned at the compensation block's front, deterministically, and the
// summary never rewrites it. 2K chars is the plan's cap — enough for a task
// statement / acceptance criteria, small enough to ride every request without
// meaningfully moving the floor. Derived from the LIVE transcript rather than
// from the copy, so it survives both light's user-text shells and hard's
// prefix cuts (and is still the same bytes after a restart).
export const TASK_CONTRACT_MAX_CHARS = 2_000

// ── Bounded file backfill (PLAN-compaction-bands D15 / M5) ────────────────
// After a cut drops old tool cycles, the model often re-reads a file it just
// WROTE/EDITED to recover text it itself produced. The backfill re-injects the
// newest write/edit targets' CURRENT on-disk contents (bounded) as
// compensation, so the next turns need no discovery round. Budget-scaled like
// the other bands: 12K is the 200K-window ceiling; small windows keep a
// proportional slice (floor 2K) instead of eating the whole floor. Files whose
// content is still verbatim in the kept tail are skipped.
export const FILE_BACKFILL_MAX_TOKENS = 12_000
const FILE_BACKFILL_MIN_TOKENS = 2_000
const FILE_BACKFILL_MAX_FILES = 10
const FILE_BACKFILL_MARKER = '【最近改动文件回填】'

export function fileBackfillTokens(targetTokens?: number): number {
  if (typeof targetTokens !== 'number' || !Number.isFinite(targetTokens) || targetTokens <= 0) return 0
  return Math.min(
    FILE_BACKFILL_MAX_TOKENS,
    Math.max(FILE_BACKFILL_MIN_TOKENS, Math.round(targetTokens * 0.12)),
  )
}

/** A cut runs on the request path: one unreachable file must not hold the turn
 *  hostage. Per-file read deadline (the OCR arm's precedent). */
const FILE_BACKFILL_READ_TIMEOUT_MS = 1_500
/** Verbatim-coverage probe: how many leading chars of a file must appear in
 *  the kept tail before the file counts as already visible. */
const FILE_BACKFILL_COVER_PROBE_CHARS = 200
/** Header + per-message wrapper allowance: the budget covers what ships, not
 *  just the file bodies, so the marker line and message envelopes are reserved
 *  up front instead of overshooting the landing by a few dozen tokens. */
const FILE_BACKFILL_HEADER_RESERVE_TOKENS = 200

/** One file prepared for backfill: the path, the fitted (possibly truncated)
 *  body, and its priced weight. */
export interface FileBackfillEntry {
  path: string
  text: string
  tokens: number
}

/** The newest write/edit calls whose argument names a file that can be read
 *  back. Failed calls are skipped: a write that errored did not change disk,
 *  so re-injecting the path would advertise content the model never produced.
 *  Deduped by path keeping the newest call; capped at FILE_BACKFILL_MAX_FILES. */
export function backfillCandidates(messages: readonly AgentMessage[]): string[] {
  const failed = new Set<string>()
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result' && (block as ToolResultBlock).is_error) {
        failed.add((block as ToolResultBlock).tool_use_id)
      }
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = messages.length - 1; i >= 0 && out.length < FILE_BACKFILL_MAX_FILES; i--) {
    const blocks = messages[i].contentBlocks
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]
      if (block.type !== 'tool_use') continue
      const tu = block as ToolUseBlock
      if (tu.name !== 'write' && tu.name !== 'edit') continue
      if (failed.has(tu.id)) continue
      const path = (tu.input as Record<string, unknown> | undefined)?.file_path
      if (typeof path !== 'string' || !path.trim()) continue
      if (seen.has(path)) continue
      seen.add(path)
      out.push(path)
      if (out.length >= FILE_BACKFILL_MAX_FILES) break
    }
  }
  return out
}

/** All string payloads of a message, newline-joined — the surface the
 *  verbatim-coverage probe searches. JSON.stringify keeps tool_use arguments
 *  (the write/edit echo) searchable. */
function coverageTextOf(message: AgentMessage): string {
  const parts: string[] = []
  for (const block of message.contentBlocks) {
    if (block.type === 'text') parts.push((block as TextBlock).text ?? '')
    else if (block.type === 'tool_use') parts.push(JSON.stringify((block as ToolUseBlock).input ?? {}))
    else if (block.type === 'tool_result') parts.push((block as ToolResultBlock).content ?? '')
  }
  return parts.join('\n')
}

/** Is the file's body already visible verbatim in the kept tail? True when the
 *  leading probe (or the whole body, for short files) appears — the write echo
 *  or a still-full read result covers it, and a second copy would be pure
 *  duplication. */
export function fileCoveredInMessages(messages: readonly AgentMessage[], content: string): boolean {
  const body = content.trim()
  if (!body) return false
  const probe = body.length <= FILE_BACKFILL_COVER_PROBE_CHARS
    ? body
    : body.slice(0, FILE_BACKFILL_COVER_PROBE_CHARS)
  const blob = messages.map(coverageTextOf).join('\n')
  return blob.includes(probe)
}

/** Fit a file body into the remaining token budget. Whole files ride verbatim
 *  when they fit; a larger body keeps the longest fitting head plus an honest
 *  truncation marker. Null when even a minimal head would not fit (the budget
 *  is exhausted — the caller moves on). */
export function fitBackfillText(content: string, maxTokens: number): { text: string; tokens: number } | null {
  if (maxTokens <= 0) return null
  const whole = estimateTextTokens(content)
  if (whole <= maxTokens) return { text: content, tokens: whole }
  // The marker is part of what ships: reserve its weight BEFORE sizing the
  // head, or a head that fills the budget exactly comes back over it and gets
  // rejected even though a useful prefix would have fit.
  const marker = `\n…[文件回填截断，共 ${content.length} 字符，完整内容请 read]`
  const headBudget = maxTokens - estimateTextTokens(marker)
  if (headBudget <= 0) return null
  let lo = 0
  let hi = content.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimateTextTokens(content.slice(0, mid)) <= headBudget) lo = mid
    else hi = mid - 1
  }
  if (lo < 200) return null
  const text = content.slice(0, lo) + marker
  const tokens = estimateTextTokens(text)
  return tokens <= maxTokens ? { text, tokens } : null
}

/** Render prepared entries as synth messages. One message per file (the
 *  post-ladder filter drops entries individually); the section header rides the
 *  first. Ids are `file_backfill_<i>` — synthetic, never summarized. */
function makeFileBackfillMessages(entries: readonly FileBackfillEntry[]): AgentMessage[] {
  return entries.map((entry, i) => ({
    id: `file_backfill_${i}`,
    role: 'user',
    createdAt: new Date(0).toISOString(),
    contentBlocks: [{
      type: 'text',
      text: `${i === 0 ? `${FILE_BACKFILL_MARKER}\n以下是本会话最近写入/编辑过的文件，回填其当前磁盘内容（最新优先；超出预算已截断）：\n\n` : ''}### ${entry.path}\n${entry.text}`,
    }],
  }))
}


// ── Refill breaker (PLAN-context-zcode-benchmarks P1) ───────────────────
// The fit-based layers (light/hard) drop on the pass that crosses the line;
// if the copy re-crosses within fewer than this many tool rounds, something
// is refilling it faster than the turn consumes it (a large file or tool
// output being re-read whole every round). REFILL_BREAKER_LIMIT consecutive
// refills trip the breaker: summary absorption pauses until a request enters
// with the rhythm normalized again. Deliberately NOT a hard error (ZCode's
// ModelContextExceeded shape): nano/light/hard/emergency are zero-LLM and
// keep every request fitted — the churn the breaker owns is the summary LLM
// call and the byte-churn it injects, not overflow safety.
export const REFILL_TOOL_TURN_THRESHOLD = 3
export const REFILL_BREAKER_LIMIT = 3

// ── Copy-price calibration bounds (module scope: the probe imports these) ──
// `copyTokens = copyTokensOf(...) × clamp(wire/raw, MIN, MAX)`. Convergence
// needs `raw/wire ∈ [1/MAX, 1/MIN]`. The old [0.6, 1.6] only covered
// `[0.625, 1.667]`; the 2026-11-22 replay over two real sessions measured
// `raw/wire ∈ [0.42, 4.25]`, i.e. `ratio = wire/raw ∈ [0.235, 2.38]`. Both
// ends were pinned: 40/40 requests at the 0.60 floor in conv_20261117170141
// (price/wire 1.82× → the epoch cut at ~47% of the real window), 13/40 at the
// 1.60 ceiling with 7 UNDER-reads in conv_20261120152212 (D12's overflow
// direction, which review_20261121.md:208 never registered). [0.2, 2.5]
// covers that whole domain with margin (`raw/wire ∈ [0.40, 5.00]`); the
// finite/positive guard and the next request's own usage report (D12) keep a
// single outlier from sticking. See _review/review_20261122.md. Exported so
// the replay probe cannot drift from the shipped bounds.
export const COPY_CALIBRATION_MIN = 0.2
export const COPY_CALIBRATION_MAX = 2.5

export interface CompactTracking {
  /** Completed tool batches since the last compaction drop. */
  toolRoundsSinceDrop: number
  /** Consecutive drops that landed within REFILL_TOOL_TURN_THRESHOLD rounds
   *  of the previous one. */
  consecutiveRefills: number
  /** Breaker state: the history-summary absorption (first build AND
   *  extension) is paused while true; nano/light/hard/emergency keep running. */
  summarySuspended: boolean
}

export function makeCompactTracking(): CompactTracking {
  return { toolRoundsSinceDrop: 0, consecutiveRefills: 0, summarySuspended: false }
}

// ── Display-side nano pricing (ContextRing projection, 2026-10-24) ──────
// The ring's mid-batch over-read: its tail is priced RAW (every tool_result
// whole) while the next request's nano pass replaces old results with
// placeholders before anything ships — tool-heavy turns pinned the ring at
// 79–96% while the wire carried ~60% (conv_20261021155951). This helper
// mirrors nanoCompact's DECISION deterministically (protection window + quota
// caps + the epoch cut target + placeholder pricing) without the live engine's
// mandates, which only it knows — the two share planNanoArchival, so neither
// can drift. Tail-only callers pass a
// slice: quotas/protection are computed over exactly that slice, and the target
// needs the caller's anchor (baselineTokens) because it compares the whole
// copy's usage to the INPUT budget. The approximation errs toward OVER-reading
// the shipped copy, never under it.
/** TOKEN-unit placeholder price — the number is NOT a char count. The printed
 *  placeholder ('⟨archived: <uuid>⟩' + the two multibyte glyphs, ~45 chars)
 *  is really ~13-20 tokens by estimateTextTokens; 45 keeps the OVER-reading
 *  direction this section declares (each compressed result prices a little
 *  high, never low). "Correcting" it to the char-true token count would make
 *  the ring reading silently sag — re-derive the direction note above in the
 *  same change or leave it alone. (review_20261025 低3) */
export const NANO_PLACEHOLDER_COST = 45

/** PLAN-0.5.3 二：图片归档的保鲜窗。KEEP 是**保底**——图片在自身回合之后的
 *  KEEP 个真实用户回合内原样上线（正在讨论的截图/粘贴图必须还能被看到），
 *  从第 KEEP+1 个后续用户回合起才降级；而且降级只发生在真的切割时
 *  （archiveStaleImages 只挂在 directCut 里，不按请求重推导）。
 *  每张在线图 ≈1600 tokens（真实 wire 价），不归档就是每请求永久重付。 */
export const IMAGE_ARCHIVE_KEEP_USER_TURNS = 2

/** 图片像素离开上下文后的请求副本占位（归档步与 AgentEngine 的 vision:false
 *  降级共用这一条文案）。**必须写明文件还在盘上、可以用 ocr 补看**——只给
 *  路径的占位会被模型读成「当前会话没有视觉通道」，实际只是像素没随请求
 *  发送；`[image:` 前缀保留，模型既有的标记先验不被打断。 */
export function imagePlaceholderOf(path: string): string {
  return `[image: ${path} — not in context; the file is on disk, use ocr to read it]`
}

/** 归档时能拿到 OCR 文本的单张图字数帽（约 1K–1.4K tokens，仍在 1600 的
 *  图片价之下）。OCR 一张截图能吐出上万字，不封顶会把「归档省下的图价」
 *  立刻用文字还回去，还可能把切割落点顶过线。 */
export const IMAGE_ARCHIVE_OCR_CHAR_CAP = 2000

/** 单次切割最多为一几张图跑 OCR：OCR 是秒级 CPU 推理，切割又卡在请求
 *  路径上，一堆陈年截图不能把这一刀拖成半分钟。超出的图只拿路径指针。 */
export const IMAGE_ARCHIVE_OCR_MAX_FILES = 4

/** 单张图的 OCR 时限（引擎侧 Promise.race 的帽）。OCR 模型缺失会快速抛
 *  （回落指针），只有异常大图/卡死才会撞这个上限。 */
export const IMAGE_ARCHIVE_OCR_TIMEOUT_MS = 10_000

/** 一整刀的 OCR 总预算。单图有 10s 帽，但 4 张串行撞满会把这一回合的首字
 *  延迟拖到 40s——切割卡在请求路径上，宁可放弃后面的图（只留指针），
 *  也别让陈年截图拖死当前回合。被放弃的 OCR 仍在引擎里跑完并进缓存，
 *  下一次切割直接命中。 */
export const IMAGE_ARCHIVE_OCR_TOTAL_MS = 12_000

/** 归档块文案：有 OCR 文本就把「像素已离开上下文」和文本一起交给模型——
 *  视觉负责当下的理解，OCR 负责长期可查（2026-11-29 用户裁定方向）。
 *  取不到（未装模型/超时/空文本）回落成带 ocr 提示的路径指针，绝不静默
 *  消失，也不伪装成「本会话没有视觉通道」。 */
export function imageArchiveTextOf(path: string, ocrText: string | null): string {
  const body = ocrText?.trim()
  if (!body) return imagePlaceholderOf(path)
  const clipped =
    body.length > IMAGE_ARCHIVE_OCR_CHAR_CAP
      ? `${body.slice(0, IMAGE_ARCHIVE_OCR_CHAR_CAP)}\n…[ocr truncated]`
      : body
  return `[image: ${path} — pixels dropped from context; OCR text follows]\n${clipped}`
}

/** 给 OCR 读取套一层时限（到点解出 null）。被放弃的 promise 继续在后台跑完，
 *  结果仍会进引擎缓存，下一次切割直接命中。 */
function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** Hot tool-result zone (PLAN-compaction-bands D5): the newest tool_results,
 *  walked newest → oldest, whose summed price stays inside this budget are
 *  never archived. A TOKEN budget, not a message count — one user message can
 *  carry many results, and the retired 4-message window measured 22–41K wire.
 *  Scaled off the cut target (floor ≈ 0.46y at the 200K setting): 200K → ~26K
 *  (floor 92K), 120K → ~17K (floor 60K), 64K → 12K (floor 38K). Callers with
 *  no target (the quota walk) use the full-size constant. */
export const HOT_TOOL_RESULT_TOKENS = 28_000
export const HOT_TOOL_RESULT_MIN_TOKENS = 12_000
export const HOT_TOOL_RESULT_MAX_TOKENS = 32_000
export function hotToolResultTokens(targetTokens?: number): number {
  // 0 is a LEGITIMATE target (cut to empty) — scale it to the floor of the
  // budget instead of falling back to the no-pressure default. Only an absent
  // or nonsensical target means "no pressure known".
  if (typeof targetTokens !== 'number' || !Number.isFinite(targetTokens) || targetTokens < 0) {
    return HOT_TOOL_RESULT_TOKENS
  }
  return Math.min(HOT_TOOL_RESULT_MAX_TOKENS, Math.max(HOT_TOOL_RESULT_MIN_TOKENS, Math.round(targetTokens * 0.28)))
}

/** Never compressed — not by the quota walk, not even by an explicit
 *  mandate (`mandateToolResultIds`). Their results ARE the interaction. */
export const NANO_TIER3_NAMES = new Set(['ask_user', 'create_plan', 'advance_plan'])
/** Results nano never archives: the interaction itself (tier 3) and the small
 *  edit/write acknowledgements — their payload is the ARGUMENT side (plan 4.4),
 *  the result body carries nothing worth trading for a pointer. */
const NANO_NEVER_ARCHIVE = new Set([...NANO_TIER3_NAMES, 'edit', 'write'])

/** Per-tool retention outside the hot zone (plan 4.2). The table is about
 *  REPLAY COST, not tool prestige: a failed exec is reasoning material while a
 *  successful log is mostly noise, and a read snapshot may already be stale.
 *  The walk keeps the newest results first, so an older success cannot evict a
 *  newer one. `tokenCap` bounds the summed price of one tool's kept full
 *  results (a read that keeps 8× could otherwise eat the floor); the global
 *  cap does the same across tools. */
interface NanoRetentionRule {
  keep: number
  /** exec only: failed results are the reasoning trail — keep more of them. */
  keepFailed?: number
  tokenCap?: number
}
const NANO_RETENTION: Record<string, NanoRetentionRule> = {
  exec: { keep: 3, keepFailed: 8, tokenCap: 16_000 },
  read: { keep: 8, tokenCap: 16_000 },
  search: { keep: 3 },
  find: { keep: 2 },
  list_dir: { keep: 2 },
  webfetch: { keep: 3 },
  spawn_agent: { keep: 3 },
  pick_skill: { keep: 2 },
  // help 结果的钉住（PLAN-lazy-tool-call C5）：懒加载工具的 schema 只活在
  // pick_tool 的结果里——tools 数组不再带它。长会话平均压缩 6 次，保留表若只留
  // 2 条，较早 help 过的工具每次压缩后都得重取一遍；所以留最新 4 条，并用
  // 12K 的单工具 tokenCap 兜住「整服务器 help」（office 一家的 schema + 手册
  // ≈ 10K token）——不设上限会把压缩后的地板抬高、让下一次压缩更早。超出的
  // 照常归档成带 tool_result_id 的指针，`call` 的参数错误自愈是第二层兜底。
  pick_tool: { keep: 4, tokenCap: 12_000 },
  tool_result_search: { keep: 2 },
  recall: { keep: 4 },
  experience_read: { keep: 4 },
  memory_save: { keep: 4 },
  install: { keep: 2 },
}
const NANO_DEFAULT_RETENTION: NanoRetentionRule = { keep: 3, tokenCap: 16_000 }
/** Global cap on the kept full results of every tool together (plan 4.2). */
export const NANO_RETAINED_TOKENS_CAP = 32_000
/** `read` keeps only its newest N results per path — an old snapshot may have
 *  been rewritten by an edit since. */
export const NANO_READ_SAME_PATH_KEEP = 2

/** The path a tool_use names, for the read same-path rule. The built-in read
 *  tool uses `file_path`; the other spellings cover hosted/legacy tools. */
function nanoToolPathOf(use: ToolUseBlock | undefined): string | null {
  if (!use || !use.input || typeof use.input !== 'object') return null
  for (const key of ['file_path', 'path', 'target_file', 'notebook_path']) {
    const value = (use.input as Record<string, unknown>)[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return null
}

// ── Nano's role inside a cut ───────────────────────────────────────────
// nano used to run on its own fit gate (open at 0.60·window, archive down to
// 0.50·window, defer under a 4K reclaim floor) with a ledger (`gateArchivedIds`)
// carrying placeholders across requests so an honest gate could not bounce.
// All of that is gone: nano is now step 2 of a cut whose target the epoch
// predicate already chose, and the placeholders live in the FROZEN base —
// there is nothing to bounce back, because the copy is not re-derived from the
// transcript. The tier quota survives unchanged as the CAP on how much one
// pass may take: the newest full batch of a tier stays whole.
/** One tool_result's reclaimable weight: its priced text minus the placeholder
 *  that replaces it, floored at 0 (a result shorter than the placeholder has
 *  nothing to give). Memoized per block OBJECT: the ring re-prices the whole
 *  transcript on every mirror patch (see nanoBlockPrice), and a tool_result's
 *  bytes never change while its identity holds — applySessionEvent replaces
 *  the blocks it touches rather than mutating them (mirror.ts tool_status). */
const reclaimableCache = new WeakMap<ToolResultBlock, number>()
function nanoReclaimableTokens(block: ToolResultBlock): number {
  const hit = reclaimableCache.get(block)
  if (hit !== undefined) return hit
  const saving = Math.max(0, estimateTextTokens(block.content || '') - NANO_PLACEHOLDER_COST)
  reclaimableCache.set(block, saving)
  return saving
}

/** A block's raw wire price — shared so the projection's "what would ship
 *  unarchived" pass and its planned-prefix pass cannot price one block two
 *  different ways.
 *
 *  Memoized per block OBJECT (WeakMap): ContextRing re-runs this over the
 *  entire transcript on every render, and scenario ② of
 *  scripts/probe-chat-stream-perf.mjs measured the uncached walk at ~49% of
 *  renderer self-samples (600 tool_status patches → ~15ms of pure
 *  re-tokenization per patch). The mirror's identity contract is what makes
 *  the memo sound: a patch REPLACES the touched message/block object and
 *  leaves every untouched block identical (mirror.ts tool_status), so only
 *  the one block that changed misses. Never write into a block after it has
 *  been priced, or the entry goes stale. */
const blockPriceCache = new WeakMap<ContentBlock, number>()
function nanoBlockPrice(block: ContentBlock): number {
  const hit = blockPriceCache.get(block)
  if (hit !== undefined) return hit
  let price = 0
  // 与 estimateBlocksTokens 同价：tool_result 带截图（imageData）时那笔图片
  // 价也要算——这里少算，planNanoArchival 的计划节省与 reclaim 账就会偏大
  // 而实际几乎没减负。
  if (block.type === 'tool_result') {
    const tr = block as ToolResultBlock
    price = estimateTextTokens(tr.content || '') + (tr.imageData ? IMAGE_BLOCK_TOKEN_ESTIMATE : 0)
  } else if (block.type === 'text') price = estimateTextTokens((block as TextBlock).text)
  else if (block.type === 'tool_use') price = estimateTextTokens(JSON.stringify((block as ToolUseBlock).input) + (block as ToolUseBlock).name)
  else if (block.type === 'thinking') price = estimateTextTokens((block as { thinking: string }).thinking)
  blockPriceCache.set(block, price)
  return price
}

interface NanoArchivalPlan {
  /** tool_use ids whose tool_result becomes a placeholder this pass. */
  ids: Set<string>
  /** Heuristic tokens the pass takes off the copy. */
  reclaimedTokens: number
}

/** What the last nano pass decided. The cut log prints one line from this so
 *  "how deep did the cut go" is measurable without a post-hoc DB query. */
export interface NanoArchiveStats {
  /** Heuristic copy usage the directed walk priced. 0 when nothing was
   *  priced (no window / no cut). */
  used: number
  /** Results this pass took. */
  archived: number
  reclaimed: number
  /** Where the pass was aiming (heuristic units); 0 when it had no target. */
  target: number
}

/**
 * THE archival classification, for both consumers: nanoCompact (live, with the
 * model's mandates) and estimateAfterNanoTokens (ring projection, without them
 * — it may over-read, never under). ONE implementation; a drifted copy in the
 * projection would silently misprice every ring reading.
 *
 * Protection is two-layered (plan D5 / 4.2): the HOT zone is a token budget
 * over the newest tool_results, and outside it the per-tool retention table
 * keeps the newest N results of each tool (with per-tool and global token
 * caps). Everything else that is archivable becomes a candidate, in document
 * order (oldest first). `protectedIds` is also the answer `free_results` needs:
 * a mandate cannot take what an automatic pass must keep.
 */
interface NanoClassification {
  /** Hot zone ∪ retention table: never archived by a pass. */
  protectedIds: Set<string>
  /** Archivable results, document order (oldest first). */
  candidates: Array<{ id: string; saving: number }>
  /** Every tool_use by id — the name/path a decision needs. */
  useById: Map<string, ToolUseBlock>
}

function classifyNanoArchival(messages: AgentMessage[], hotBudget: number): NanoClassification {
  const protectedIds = new Set<string>()
  const useById = new Map<string, ToolUseBlock>()
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_use') useById.set(block.id, block)
    }
  }

  // ── Hot zone: newest tool_results until the token budget fills ────────
  // At least the newest block is always protected, even when it alone costs
  // more than the budget — archiving the result the model is reading right now
  // is never the cheap move.
  let hotSpent = 0
  let sawAny = false
  outer: for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].contentBlocks
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]
      if (block.type !== 'tool_result') continue
      const price = nanoBlockPrice(block)
      if (sawAny && hotSpent + price > hotBudget) break outer
      protectedIds.add(block.tool_use_id)
      hotSpent += price
      sawAny = true
    }
  }

  // ── Retention table outside the hot zone ─────────────────────────────
  // Walk newest → oldest: a result that fits its tool's remaining quota
  // (count, per-tool tokens, global tokens, same-path) is kept; every other
  // eligible result becomes a candidate. Placeholders are already archived —
  // they neither consume quota nor need another pass.
  const kept = new Map<string, { keep: number; failed: number; tokens: number }>()
  const pathKept = new Map<string, number>()
  let keptTotal = 0
  const newestFirst: Array<{ id: string; saving: number }> = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role !== 'user') continue
    const blocks = msg.contentBlocks
    for (let j = blocks.length - 1; j >= 0; j--) {
      const block = blocks[j]
      if (block.type !== 'tool_result') continue
      const id = block.tool_use_id
      if (protectedIds.has(id)) continue
      const content = block.content || ''
      if (TOOL_RESULT_PLACEHOLDER_PREFIXES.some((p) => content.startsWith(p))) continue
      const use = useById.get(id)
      const name = use?.name
      if (!name || NANO_NEVER_ARCHIVE.has(name)) continue
      const rule = NANO_RETENTION[name] ?? NANO_DEFAULT_RETENTION
      const state = kept.get(name) ?? { keep: 0, failed: 0, tokens: 0 }
      kept.set(name, state)
      const price = nanoBlockPrice(block)
      const failed = block.is_error === true
      const countLeft = failed && rule.keepFailed != null ? state.failed < rule.keepFailed : state.keep < rule.keep
      const toolTokenLeft = state.tokens + price <= (rule.tokenCap ?? Number.POSITIVE_INFINITY)
      const globalTokenLeft = keptTotal + price <= NANO_RETAINED_TOKENS_CAP
      const path = name === 'read' ? nanoToolPathOf(use) : null
      const samePathLeft = path ? (pathKept.get(path) ?? 0) < NANO_READ_SAME_PATH_KEEP : true
      if (countLeft && toolTokenLeft && globalTokenLeft && samePathLeft) {
        if (failed && rule.keepFailed != null) state.failed++
        else state.keep++
        state.tokens += price
        keptTotal += price
        if (path) pathKept.set(path, (pathKept.get(path) ?? 0) + 1)
        protectedIds.add(id)
        continue
      }
      newestFirst.push({ id, saving: nanoReclaimableTokens(block) })
    }
  }
  return { protectedIds, useById, candidates: newestFirst.reverse() }
}

/** The ids a `free_results` mandate cannot take (shared with nanoCompact). */
export function nanoProtectedIds(messages: AgentMessage[], targetTokens?: number): Set<string> {
  return classifyNanoArchival(messages, hotToolResultTokens(targetTokens)).protectedIds
}

/**
 * THE archival decision. `targetTokens` picks the mode:
 *  - ABSENT → the quota walk: no pressure known (hosted/routine projection),
 *    so take every candidate. The retention table already kept the newest
 *    per-tool batches; there is no deeper rule to apply without a budget.
 *  - PRESENT → directed: take oldest-first until `usedTokens − reclaimed`
 *    reaches the target. No ratio gate and no min-reclaim floor — the caller
 *    only calls this when it has decided to cut, and the cut's own target is
 *    the floor.
 *
 * The walk stays OLDEST-FIRST in directed mode, so the cut lands as deep as
 * the archival frontier allows; the hot zone and retention table are what keep
 * the newest material readable.
 */
function planNanoArchival(
  messages: AgentMessage[],
  opts: {
    /** Explicit model picks: count toward the bite regardless of quotas. */
    mandatedIds?: ReadonlySet<string>
    /** Directed mode: current copy usage in heuristic units. */
    usedTokens?: number
    /** Directed mode: the usage to reach. */
    targetTokens?: number
    /** Hot-zone size in heuristic tokens; defaults to the cut target's scale. */
    hotBudgetTokens?: number
  } = {},
): NanoArchivalPlan {
  const plan: NanoArchivalPlan = { ids: new Set<string>(), reclaimedTokens: 0 }
  const take = (id: string, saving: number): void => {
    plan.ids.add(id)
    plan.reclaimedTokens += saving
  }

  const hotBudget = opts.hotBudgetTokens ?? hotToolResultTokens(opts.targetTokens)
  const { protectedIds, candidates, useById } = classifyNanoArchival(messages, hotBudget)

  // Mandates first: an explicit model pick bypasses the retention table and
  // the count/token caps — but NOT the hot zone (plan D5: 热区内块永不归档;
  // the engine's free_results resolution refuses those ids for the same
  // reason, so the two layers agree).
  const mandated = opts.mandatedIds
  if (mandated?.size) {
    for (const msg of messages) {
      if (msg.role !== 'user') continue
      for (const block of msg.contentBlocks) {
        if (block.type !== 'tool_result') continue
        const id = block.tool_use_id
        if (!mandated.has(id) || plan.ids.has(id) || protectedIds.has(id)) continue
        const name = useById.get(id)?.name
        if (!name || NANO_NEVER_ARCHIVE.has(name)) continue
        const content = block.content || ''
        if (TOOL_RESULT_PLACEHOLDER_PREFIXES.some((p) => content.startsWith(p))) continue
        take(id, nanoReclaimableTokens(block))
      }
    }
  }

  const target = opts.targetTokens
  if (typeof target !== 'number') {
    for (const c of candidates) if (c.saving > 0) take(c.id, c.saving)
    return plan
  }

  // ── Directed walk ─────────────────────────────────────────────────────
  // Mandates already count toward the bite: their reclaim is part of what the
  // caller asked for, so the walk must not spend that share on extra
  // candidates.
  let budget = Math.max(0, (opts.usedTokens ?? 0) - Math.max(0, target) - plan.reclaimedTokens)
  if (budget <= 0) return plan
  for (const c of candidates) {
    if (budget <= 0) break
    if (c.saving <= 0) continue
    take(c.id, c.saving)
    budget -= c.saving
  }
  return plan
}

/**
 * Price a message list AS THE NEXT REQUEST WILL CARRY IT: planned tool_results
 * become placeholders at `NANO_PLACEHOLDER_COST`, everything else prices raw.
 * This is the ring's projection — it must over-read the shipped copy, never
 * under. `inputWindow` just arms the walk (the quota path is the fallback);
 * the DEPTH comes from `targetTokens`, the engine's live FLOOR
 * (AgentEngine.epochTarget), because that is where the ladder stops under the
 * one-landing design: a cut runs nano until the copy is back under the floor
 * or nano's caps bind. The gate/trigger line T lives above it and only decides
 * WHEN a cut happens, so it is not the projection's denominator.
 *
 * Absent `targetTokens` (hosted/RoutineWorkspace callers without the engine's
 * live line) ⇒ no deep projection: the quota walk prices what nano would do
 * with no pressure at all. The retired design derived `0.70b` here from the
 * now-deleted `epochLines`, which asked nano for a depth the pipeline had
 * already stopped cutting to; a guessed number is worse than the degraded
 * shape those callers already have for the tick.
 * `baselineTokens` is the anchor a tail-only caller priced its slice against
 * (the target is whole-copy, the slice is not).
 */
export function estimateAfterNanoTokens(messages: AgentMessage[], inputWindow?: number, baselineTokens = 0, targetTokens?: number): number {
  let raw = 0
  for (const msg of messages) for (const block of msg.contentBlocks) raw += nanoBlockPrice(block)
  const target = typeof targetTokens === 'number' && Number.isFinite(targetTokens) && targetTokens >= 0 ? targetTokens : undefined
  const plan = planNanoArchival(messages, {
    usedTokens: inputWindow ? baselineTokens + raw : undefined,
    targetTokens: inputWindow ? target : undefined,
    hotBudgetTokens: hotToolResultTokens(target),
  })
  if (plan.ids.size === 0) return raw
  // Planned blocks price at the constant (the deliberate over-read documented
  // above), not their own text — the same arithmetic the pre-merge function
  // did inline. Assistant messages price per-BLOCK throughout:
  // estimateMessagesTokens' outputTokens substitution (a gateway that honestly
  // reports completion_tokens, thinking included, replaces the block estimate)
  // is deliberately NOT mirrored — ring-side only, and the wire-report anchor
  // upstream absorbs most of the residual. (review_20261025 低3)
  let total = 0
  for (const msg of messages) {
    for (const block of msg.contentBlocks) {
      const planned = block.type === 'tool_result' && plan.ids.has(block.tool_use_id)
      total += planned ? NANO_PLACEHOLDER_COST : nanoBlockPrice(block)
    }
  }
  return total
}

// ── nano's shared classification (PLAN-context-compact-tool D3b) ───────
// The decision table itself lives beside the planner (NANO_RETENTION /
// NANO_NEVER_ARCHIVE above); the engine's free_results resolution calls the
// exported `nanoProtectedIds` so a mandate cannot take what the automatic pass
// must keep. NANO_TIER_MAP / NANO_TIER_SIZES / NANO_PROTECTION_WINDOW retired
// with PLAN-compaction-bands M2 (token hot zone + per-tool retention replaced
// the count-based batches).

/** Pure transition of the refill breaker, run once per request build after
 *  the compaction strategies are known. `droppedFit` is now the EPOCH signal:
 *  a new base materialized (`directCut.cut === true`) — under one decision
 *  point the cut IS the churn signal, and nano / thinking / light / hard are
 *  steps of that one cut rather than fit-based layers with their own gates.
 *  `emergencyTruncate` never sets it (reactive overflow backstop, does not
 *  materialize a base), but `droppedAny` still restarts the round clock: any
 *  message loss re-bases "within N rounds". Mutates `tracking` in place;
 *  returns whether THIS call tripped the breaker so the caller emits exactly
 *  one event per transition. */
export function evaluateRefillBreaker(
  tracking: CompactTracking,
  roundsAtEntry: number,
  droppedFit: boolean,
  droppedAny: boolean = droppedFit,
): { transitionedToSuspended: boolean } {
  let transitionedToSuspended = false
  if (droppedFit) {
    if (roundsAtEntry < REFILL_TOOL_TURN_THRESHOLD) {
      tracking.consecutiveRefills++
      if (tracking.consecutiveRefills >= REFILL_BREAKER_LIMIT && !tracking.summarySuspended) {
        tracking.summarySuspended = true
        transitionedToSuspended = true
      }
    } else {
      // Enough tool rounds elapsed since the last drop — the rhythm has
      // normalized, whether or not this pass dropped.
      tracking.consecutiveRefills = 0
      tracking.summarySuspended = false
    }
  }
  if (droppedAny) {
    // A drop restarts the round clock (ZCode's recordCompactSuccess shape):
    // "within N rounds" is measured from the most recent compaction.
    tracking.toolRoundsSinceDrop = 0
  } else if (roundsAtEntry >= REFILL_TOOL_TURN_THRESHOLD) {
    tracking.consecutiveRefills = 0
    tracking.summarySuspended = false
  }
  return { transitionedToSuspended }
}

export function summarizeToolCall(name: string, input: Record<string, unknown>): string {
  const i = input || {}
  const short = (v: unknown): string => {
    const s = String(v ?? '').trim()
    return s ? s.slice(0, 60) : ''
  }
  switch (name) {
    case 'read':
    case 'write':
    case 'edit': {
      const p = short(i.file_path)
      return p ? `${name} ${p}` : name
    }
    case 'exec': {
      const c = short(i.command)
      return c ? `exec ${c}` : name
    }
    case 'search': {
      const q = short(i.query)
      return q ? `search "${q}"` : name
    }
    case 'list_dir': {
      const d = short(i.dir_path)
      return d ? `list_dir ${d}` : name
    }
    case 'find': {
      const p = short(i.pattern)
      return p ? `find ${p}` : name
    }
    default:
      return name
  }
}

/** The dropped region as summarizer input, oldest first, capped at
 *  SUMMARY_INPUT_CAP chars. Also returns the ids ACTUALLY built into the
 *  text: the coverage ledger may only absorb what the summary really saw —
 *  stamping the capped-away tail as covered would permanently skip it
 *  (the hot, nearest-the-tail content exactly, review_20260929 中3). A
 *  message whose blocks hit the budget mid-way stays covered: its kept head
 *  IS in the text, the same partial shape as the per-block caps. */
function buildDroppedRegionText(region: AgentMessage[]): { text: string; coveredIds: string[] } {
  const parts: string[] = []
  const coveredIds: string[] = []
  let budget = SUMMARY_INPUT_CAP
  for (const msg of region) {
    if (budget <= 0) break
    if (!msg.contentBlocks || msg.contentBlocks.length === 0) continue
    const roleLabel = msg.role === 'user' ? '用户' : '助手'
    const lines: string[] = []
    for (const block of msg.contentBlocks) {
      if (budget <= 0) break
      if (block.type === 'text') {
        const t = (block as TextBlock).text
        if (t) lines.push(t.slice(0, SUMMARY_TEXT_CAP))
      } else if (block.type === 'tool_use') {
        const tu = block as ToolUseBlock
        lines.push(`[工具 ${summarizeToolCall(tu.name, tu.input)}]`)
      } else if (block.type === 'tool_result') {
        const trBlock = block as ToolResultBlock
        const c = (trBlock.content || '').slice(0, SUMMARY_RESULT_CAP)
        if (c) lines.push(`[${trBlock.is_error ? '工具失败' : '工具结果'}] ${c}`)
      }
      // thinking / redacted_thinking: skip — internal reasoning, no summary value
    }
    if (lines.length === 0) continue
    const text = `${roleLabel}: ${lines.join('\n')}`
    parts.push(text)
    coveredIds.push(msg.id)
    budget -= text.length
  }
  return { text: parts.join('\n\n'), coveredIds }
}

/** D9 failure arm's shrink: the NEWEST suffix of the region whose built text
 *  fits `maxTokens`. The oldest whole messages are dropped first (the region is
 *  chronological), and the returned `coveredIds` describes exactly what the
 *  smaller build carries — the retry's ledger follows the text it really sent. */
export function buildRegionSuffix(
  region: AgentMessage[],
  maxTokens: number,
): { text: string; coveredIds: string[] } {
  for (let start = 0; start < region.length; start++) {
    const built = buildDroppedRegionText(region.slice(start))
    if (!built.text.trim()) continue
    if (estimateTextTokens(built.text) <= maxTokens) return built
  }
  return { text: '', coveredIds: [] }
}

function makeHistorySummaryMessage(text: string, coverageLine?: string | null, forensicText?: string | null): AgentMessage {
  const base = coverageLine ? `${coverageLine}\n${text}` : text
  const body = forensicText ? `${base}\n\n${forensicText}` : base
  return {
    id: `summary_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    contentBlocks: [{ type: 'text', text: `【历史对话摘要】\n${body}` }],
    createdAt: new Date().toISOString(),
  }
}

function makeForensicManifestMessage(text: string): AgentMessage {
  return {
    id: `forensic_manifest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    contentBlocks: [{ type: 'text', text }],
    createdAt: new Date().toISOString(),
  }
}

/** The user's own words from the dropped region, replayed verbatim into the
 *  compacted copy. Filled newest-first (the most recent intent survives
 *  whole), then returned in chronological order so the copy still reads
 *  top-down; the one message that overflows the remaining budget is truncated
 *  with a marker rather than skipped — a pasted spec at conversation start is
 *  exactly the content worth keeping the head of. Tool-result collector
 *  messages carry no text and never match. */
export function collectUserReplays(dropped: AgentMessage[], budgetTokens = USER_REPLAY_BUDGET_TOKENS): AgentMessage[] {
  const picked: AgentMessage[] = []
  let remaining = budgetTokens
  for (let i = dropped.length - 1; i >= 0 && remaining > 0; i--) {
    const msg = dropped[i]
    if (msg.role !== 'user') continue
    const text = msg.contentBlocks
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .filter((t) => t && t.trim())
      .join('\n')
    if (!text) continue
    const tokens = estimateTextTokens(text)
    let kept = text
    if (tokens > remaining) {
      // Scale the char cut by the same per-char rate the estimator used, so
      // the kept head lands inside the remaining token budget for CJK and
      // latin text alike.
      const perChar = tokens / text.length
      kept = `${text.slice(0, Math.max(1, Math.floor(remaining / perChar)))}\n…[已截断]`
      remaining = 0
    } else {
      remaining -= tokens
    }
    // The original message object stays out of the copy (its slot was
    // truncated away); the replay is a fresh shell carrying the original id
    // and text, so identity in the live history is untouched.
    picked.push({ ...msg, contentBlocks: [{ type: 'text', text: kept }] })
  }
  return picked.reverse()
}

/** One pointer line's argument summary (PLAN-compaction-bands 4.8): the call's
 *  most identifying string argument, one-lined and shortened so 20 lines stay
 *  a few hundred tokens. `read` keeps the bare path — that is both the
 *  historical line format and the merge dedupe key; every other tool prefixes
 *  its name so two tools touching the same path stay distinct. */
function reminderPointerOf(tu: ToolUseBlock): string {
  const input = (tu.input ?? {}) as Record<string, unknown>
  const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
  const clipped = (s: string): string =>
    s.length <= REMINDER_ARG_MAX_CHARS ? s : s.slice(0, REMINDER_ARG_MAX_CHARS) + '…'
  const keys = ['file_path', 'command', 'query', 'pattern', 'url', 'path', 'name', 'task', 'id']
  let arg: string | null = null
  for (const key of keys) {
    const v = input[key]
    if (typeof v === 'string' && v.trim()) {
      arg = v
      break
    }
  }
  if (arg === null) {
    for (const v of Object.values(input)) {
      if (typeof v === 'string' && v.trim()) {
        arg = v
        break
      }
    }
  }
  if (tu.name === 'read' && arg !== null) return clipped(oneLine(arg))
  return arg === null ? tu.name : `${tu.name} ${clipped(oneLine(arg))}`
}

/** The pre-cut copy's successful tool calls whose results are no longer
 *  visible in the kept tail, as ONE synthetic reminder text (null = nothing
 *  to remind). Pass the WHOLE pre-cut copy as `dropped` when driving a real
 *  cut — light's skeleton shells keep their message ids, so the id-difference
 *  region does not contain the dropped cycles' tool_use blocks; the
 *  visibility filter below is the actual predicate. The summary prices tool
 *  results at SUMMARY_RESULT_CAP and the replays carry only user words, so
 *  without this the model loses track of which files it already read and
 *  re-probes them from disk (the conv_20260927170026 re-probe). PulseMind's
 *  shape is pointer-only, NOT ZCode's inline content replay: every production
 *  tool_result carries a `tool_result_id` minted at creation (addToolResult)
 *  and the full text is persisted to the tool_results table
 *  (persistUnsavedToolResults runs before this pipeline), so
 *  `tool_result_search` resolves any id advertised here.
 *  Newest first (the freshest calls are the ones the live work still needs);
 *  deduped by call identity with the newest winning; results in the kept
 *  tail — full or nano-placeholder form — are skipped, the placeholder being
 *  its own pointer.
 *
 *  ALL tools (PLAN-compaction-bands 4.8, M4): light's skeleton band deletes
 *  whole tool cycles, so a read-only list left dropped exec/search calls with
 *  no retrievable trace. Error results stay out — the failure trail is
 *  promotion-protected at light and summarized at cut time, and a pointer to
 *  a failed call is rarely the thing the live work needs. */
export function buildDroppedReadReminder(dropped: AgentMessage[], truncated: AgentMessage[], cap = DROPPED_READ_REMINDER_CAP): string | null {
  const visibleInTail = new Set<string>()
  for (const msg of truncated) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') visibleInTail.add((block as ToolResultBlock).tool_use_id)
    }
  }
  const resultsById = new Map<string, ToolResultBlock>()
  for (const msg of dropped) {
    if (msg.role !== 'user') continue
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') {
        const tr = block as ToolResultBlock
        resultsById.set(tr.tool_use_id, tr)
      }
    }
  }
  const picked = new Map<string, { pointer: string; resultId: string }>()
  let overflow = 0
  for (let i = dropped.length - 1; i >= 0; i--) {
    const msg = dropped[i]
    if (msg.role !== 'assistant') continue
    for (const block of msg.contentBlocks) {
      if (block.type !== 'tool_use') continue
      const tu = block as ToolUseBlock
      const tr = resultsById.get(tu.id)
      if (!tr || tr.is_error) continue
      if (TOOL_RESULT_PLACEHOLDER_PREFIXES.some((p) => tr.content.startsWith(p))) continue
      if (!tr.tool_result_id) continue // no persisted key → the id would not resolve
      if (visibleInTail.has(tu.id)) continue
      const pointer = reminderPointerOf(tu)
      // Distinct calls only: a re-read/re-run of the same target is covered by
      // the newest one's id and must not inflate the overflow note.
      if (picked.has(pointer)) continue
      if (picked.size >= cap) {
        overflow++
        continue
      }
      picked.set(pointer, { pointer, resultId: tr.tool_result_id })
    }
  }
  if (picked.size === 0) return null
  const lines = [...picked.values()].map((e) => `- ${e.pointer}（tool_result_id: ${e.resultId}）`)
  if (overflow > 0) lines.push(`（另有 ${overflow} 个更早的已归档工具调用未列出）`)
  return [
    '【已归档工具提醒】以下工具调用此前成功执行，输出原文已随旧上下文归档。需要内容时用 tool_result_search 按 tool_result_id 取回，不要重新执行或重复 read：',
    ...lines,
  ].join('\n')
}

/** Merge a reminder carried from the PREVIOUS frozen base with the one this
 *  cut re-derives. A new base is built from the old one, so reads archived two
 *  epochs ago are no longer in `dropped` — without the carry arm their pointer
 *  lines would silently disappear the first time a cut lands on top of an
 *  older cut. Fresh entries come first (newest reads), carried ones fill in
 *  behind, dedupe is by file path, and the shared cap still holds. */
export function mergeReminderText(carried: string | null, fresh: string | null, cap = DROPPED_READ_REMINDER_CAP): string | null {
  if (!carried) return fresh
  if (!fresh) return carried
  const parse = (text: string): { header: string; entries: string[]; overflow: number } => {
    const lines = text.split('\n')
    const entries: string[] = []
    let overflow = 0
    for (const line of lines.slice(1)) {
      const m = /^（另有 (\d+) 个更早的已归档(?:读取|工具调用)未列出）$/.exec(line)
      if (m) {
        overflow += Number(m[1])
        continue
      }
      if (line.startsWith('- ')) entries.push(line)
    }
    return { header: lines[0], entries, overflow }
  }
  const pathOf = (line: string): string => line.slice(2).split('（tool_result_id')[0]
  const f = parse(fresh)
  const c = parse(carried)
  const seen = new Set<string>()
  const entries: string[] = []
  let overflow = f.overflow + c.overflow
  for (const line of [...f.entries, ...c.entries]) {
    const path = pathOf(line)
    if (seen.has(path)) continue
    seen.add(path)
    if (entries.length >= cap) {
      overflow++
      continue
    }
    entries.push(line)
  }
  if (entries.length === 0) return null
  const trailer = overflow > 0 ? [`（另有 ${overflow} 个更早的已归档读取未列出）`] : []
  return [f.header, ...entries, ...trailer].join('\n')
}

/** Reminder text already baked into a frozen base, if any — the carry source
 *  for the next cut (see mergeReminderText). */
export function reminderTextOf(messages: AgentMessage[]): string | null {
  for (const msg of messages) {
    if (!msg.id.startsWith('read_reminder_')) continue
    const text = msg.contentBlocks.find((b) => b.type === 'text')
    if (text && text.type === 'text') return text.text
  }
  return null
}

const FORENSIC_MANIFEST_HEADER = '【压缩取证清单】'
const FORENSIC_READS_LABEL = '已读文件：'
const FORENSIC_ERRORS_LABEL = '失败调用：'

interface ForensicSections {
  reads: string[]
  readOverflow: number
  errors: string[]
  errorOverflow: number
}

function emptyForensicSections(): ForensicSections {
  return { reads: [], readOverflow: 0, errors: [], errorOverflow: 0 }
}

function forensicEntryKey(line: string): string {
  return line.replace(/（tool_result_id: [^）]*）$/, '').trim()
}

function parseForensicText(text: string | null | undefined): ForensicSections | null {
  if (!text) return null
  const start = text.indexOf(FORENSIC_MANIFEST_HEADER)
  if (start < 0) return null
  const out = emptyForensicSections()
  let mode: 'reads' | 'errors' | null = null
  for (const raw of text.slice(start).split('\n').slice(1)) {
    const line = raw.trim()
    if (line === FORENSIC_READS_LABEL) { mode = 'reads'; continue }
    if (line === FORENSIC_ERRORS_LABEL) { mode = 'errors'; continue }
    if (!mode) continue
    const overflow = /^（另有 (\d+) 个更早的(已读文件|失败调用)未列出）$/.exec(line)
    if (overflow) {
      if (overflow[2] === '已读文件') out.readOverflow += Number(overflow[1])
      else out.errorOverflow += Number(overflow[1])
      continue
    }
    if (!line.startsWith('- ')) continue
    if (mode === 'reads') out.reads.push(line)
    else out.errors.push(line)
  }
  return out.reads.length === 0 && out.errors.length === 0 ? null : out
}

function renderForensicSections(sections: ForensicSections): string | null {
  if (sections.reads.length === 0 && sections.errors.length === 0) return null
  const lines = [FORENSIC_MANIFEST_HEADER]
  if (sections.reads.length > 0) {
    lines.push(FORENSIC_READS_LABEL, ...sections.reads)
    if (sections.readOverflow > 0) lines.push(`（另有 ${sections.readOverflow} 个更早的已读文件未列出）`)
  }
  if (sections.errors.length > 0) {
    lines.push(FORENSIC_ERRORS_LABEL, ...sections.errors)
    if (sections.errorOverflow > 0) lines.push(`（另有 ${sections.errorOverflow} 个更早的失败调用未列出）`)
  }
  return lines.join('\n')
}

function forensicErrorLine(pointer: string, content: string, resultId?: string): string {
  const firstLine = content.replace(/\s+/g, ' ').trim().slice(0, FORENSIC_ERROR_LINE_MAX_CHARS)
  const idNote = resultId ? `（tool_result_id: ${resultId}）` : ''
  return `- ${pointer} → ${firstLine || '(no output)'}${idNote}`
}

/** Fresh forensic manifest for a cut: every successfully-read file and every
 *  failed call whose result is leaving the visible tail. Unlike the 20-line
 *  prompt reminder this inventory is durable (carried in the summary) and
 *  deliberately includes error results — the failure trail is the part a
 *  compressed coding agent most needs to avoid repeating. Newest first,
 *  deduped per pointer, capped per section. */
export function buildForensicManifest(dropped: AgentMessage[], truncated: AgentMessage[]): string | null {
  const visibleInTail = new Set<string>()
  for (const msg of truncated) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') visibleInTail.add((block as ToolResultBlock).tool_use_id)
    }
  }
  const resultsById = new Map<string, ToolResultBlock>()
  for (const msg of dropped) {
    if (msg.role !== 'user') continue
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') {
        const tr = block as ToolResultBlock
        resultsById.set(tr.tool_use_id, tr)
      }
    }
  }
  const reads = new Map<string, string>()
  const errors = new Map<string, string>()
  let readOverflow = 0
  let errorOverflow = 0
  for (let i = dropped.length - 1; i >= 0; i--) {
    const msg = dropped[i]
    if (msg.role !== 'assistant') continue
    for (const block of msg.contentBlocks) {
      if (block.type !== 'tool_use') continue
      const tu = block as ToolUseBlock
      if (visibleInTail.has(tu.id)) continue
      const tr = resultsById.get(tu.id)
      if (!tr) continue
      const pointer = reminderPointerOf(tu)
      if (tr.is_error) {
        const line = forensicErrorLine(pointer, tr.content || '', tr.tool_result_id)
        const key = forensicEntryKey(line)
        if (errors.has(key)) continue
        if (errors.size >= FORENSIC_ERROR_CAP) { errorOverflow++; continue }
        errors.set(key, line)
      } else if (tu.name === 'read') {
        if (reads.has(pointer)) continue
        if (reads.size >= FORENSIC_READ_CAP) { readOverflow++; continue }
        reads.set(pointer, tr.tool_result_id ? `- ${pointer}（tool_result_id: ${tr.tool_result_id}）` : `- ${pointer}`)
      }
    }
  }
  return renderForensicSections({
    reads: [...reads.values()],
    readOverflow,
    errors: [...errors.values()],
    errorOverflow,
  })
}

/** Forensic manifest already baked into a frozen base's summary, if any —
 *  the carry source for the next cut. */
export function forensicManifestTextOf(messages: AgentMessage[]): string | null {
  for (const msg of messages) {
    if (!msg.id.startsWith('summary_')) continue
    const textBlock = msg.contentBlocks.find((b) => b.type === 'text')
    if (textBlock && textBlock.type === 'text' && textBlock.text.includes(FORENSIC_MANIFEST_HEADER)) {
      return textBlock.text.slice(textBlock.text.indexOf(FORENSIC_MANIFEST_HEADER))
    }
  }
  return null
}

/** Merge carried + fresh manifests (fresh first, dedupe by entry key, shared
 *  caps) so a cut landing on an older cut keeps every earlier read/failure. */
export function mergeForensicManifest(carried: string | null, fresh: string | null): string | null {
  const c = parseForensicText(carried) ?? emptyForensicSections()
  const f = parseForensicText(fresh) ?? emptyForensicSections()
  const mergeSection = (freshLines: string[], carriedLines: string[], cap: number, freshOverflow: number, carriedOverflow: number) => {
    const out: string[] = []
    const seen = new Set<string>()
    let overflow = freshOverflow + carriedOverflow
    for (const line of [...freshLines, ...carriedLines]) {
      const key = forensicEntryKey(line)
      if (seen.has(key)) continue
      seen.add(key)
      if (out.length >= cap) { overflow++; continue }
      out.push(line)
    }
    return { lines: out, overflow }
  }
  const reads = mergeSection(f.reads, c.reads, FORENSIC_READ_CAP, f.readOverflow, c.readOverflow)
  const errors = mergeSection(f.errors, c.errors, FORENSIC_ERROR_CAP, f.errorOverflow, c.errorOverflow)
  return renderForensicSections({
    reads: reads.lines,
    readOverflow: reads.overflow,
    errors: errors.lines,
    errorOverflow: errors.overflow,
  })
}

/** Successful read paths leaving the visible tail — fed back into the
 *  executor's read-before-write ledger after a cut (and after an engine
 *  restart that rehydrates a compacted history) so the summary's
 *  "already read" claim and the live gate agree. */
export function collectCompactedReadPaths(dropped: AgentMessage[], truncated: AgentMessage[]): string[] {
  const visibleInTail = new Set<string>()
  for (const msg of truncated) {
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') visibleInTail.add((block as ToolResultBlock).tool_use_id)
    }
  }
  const resultsById = new Map<string, ToolResultBlock>()
  for (const msg of dropped) {
    if (msg.role !== 'user') continue
    for (const block of msg.contentBlocks) {
      if (block.type === 'tool_result') {
        const tr = block as ToolResultBlock
        resultsById.set(tr.tool_use_id, tr)
      }
    }
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const msg of dropped) {
    if (msg.role !== 'assistant') continue
    for (const block of msg.contentBlocks) {
      if (block.type !== 'tool_use') continue
      const tu = block as ToolUseBlock
      if (tu.name !== 'read' || visibleInTail.has(tu.id)) continue
      const tr = resultsById.get(tu.id)
      if (!tr || tr.is_error) continue
      const fp = (tu.input as Record<string, unknown> | undefined)?.file_path
      if (typeof fp !== 'string' || !fp.trim()) continue
      const key = fp.trim()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(key)
    }
  }
  return out
}

/** Synthetic messages a cut synthesizes itself. They carry no transcript
 *  identity: their text is re-derived (summary, task contract) or carried
 *  (reminder), so a new base must never treat them as droppable source
 *  material. */
export function isSyntheticMessage(msg: AgentMessage): boolean {
  return msg.id.startsWith('summary_') || msg.id.startsWith('read_reminder_') ||
    msg.id.startsWith('task_contract_') || msg.id.startsWith('file_backfill_') ||
    msg.id.startsWith('forensic_manifest_')
}

/** The pinned task contract message (PLAN-compaction-bands 4.9): the first
 *  user message's head, verbatim and deterministic. A fixed id keeps it a
 *  singleton across cuts (and makes the carry arm trivial). */
function makeTaskContractMessage(text: string): AgentMessage {
  return {
    id: 'task_contract_pinned',
    role: 'user',
    createdAt: new Date(0).toISOString(),
    contentBlocks: [{
      type: 'text',
      text: `【任务契约·钉住】以下是本次任务的第一条用户指令（原文开头，不随摘要改写）：\n${text}`,
    }],
  }
}

function makeDroppedReadReminderMessage(text: string): AgentMessage {
  return {
    id: `read_reminder_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    role: 'user',
    contentBlocks: [{ type: 'text', text }],
    createdAt: new Date().toISOString(),
  }
}

/** MM-DD HH:mm in local time — the shape the rest of the app speaks. */
function formatStamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** The mechanical coverage line for the history-summary message
 *  (PLAN-context-summary-structure): the covered span's first/last timestamp
 *  plus message / user-turn counts — facts computed in code, never trusted to
 *  the summarizer LLM. Rendered per-pass from the covered set and injected
 *  into the summary MESSAGE only, never into the cached text: the cache stays
 *  pure LLM output (the 20K cap, the roll input, the persisted shape and
 *  event.summary.text are untouched), and a line frozen inside it would go
 *  stale as coverage grows. Cache-stable by construction: covered growth is
 *  exactly what already breaks the request prefix at the user replays, which
 *  sit BEFORE the summary message; passes with an unchanged covered set
 *  render the identical line. `covered` is always a subset of `dropped` (it
 *  is the ledger of what was dropped and summarized); ids outside it are
 *  ignored, so an empty or foreign set renders no line (the notes-only
 *  landing). */
export function buildSummaryCoverageHeader(dropped: AgentMessage[], covered: Set<string>): string | null {
  if (covered.size === 0) return null
  const msgs = dropped.filter((m) => covered.has(m.id))
  if (msgs.length === 0) return null
  // 用户发言 = 带正文的用户消息——与 collectUserReplays 的口径一致。
  // addToolResult 给每个工具批铸造 role:'user'、只含 tool_result 块的收集
  // 消息，按 role 计数会把它们全算成发言：压实最重的会话收集消息落得最多，
  // 虚报可达 10 倍（review_20261006 中5）——这一行的存在意义是机械事实，
  // 口径必须与转写其他地方对齐。
  const userTurns = msgs.filter((m) => m.role === 'user' && m.contentBlocks.some((b) => b.type === 'text')).length
  const start = formatStamp(msgs[0].createdAt)
  const end = formatStamp(msgs[msgs.length - 1].createdAt)
  const span = start === end ? start : `${start} – ${end}`
  return `〔覆盖〕${span} · 已压缩 ${msgs.length} 条消息（用户发言 ${userTurns} 条）`
}

/** Transcript ids minted by the pipeline embed their creation epoch in ms
 *  (`msg_<ms>_<rand>`, and the regroup variant `regroup_msg_<ms>_<rand>`).
 *  A regroup id is TRANSIENT — it is minted while regrouping tool results and
 *  never lands in the DB — so the persisted summary frontier can be an id that
 *  no message in the rehydrated transcript carries. The epoch still says where
 *  that frontier sat in time. Null for any other id shape. (review_20261103
 *  :56-58 高1; conv_20261120152212's frontier is exactly this shape.) */
function frontierEpochMs(id: string): number | null {
  const m = /^(?:regroup_)?msg_(\d{13})_/.exec(id)
  if (!m) return null
  const ms = Number(m[1])
  return Number.isFinite(ms) && ms > 0 ? ms : null
}

/** The coverage a frontier POSITION claims, expressed in BOTH id spaces the
 *  pipeline runs in.
 *
 *  A rehydrated cache knows one frontier id and nothing else, so coverage is
 *  rebuilt from position: everything the predicate accepts. Every consumer then
 *  asks `covered.has(m.id)` about messages taken from the COPIED transcript —
 *  and that copy is not the transcript. `regroupToolResults` replaces each
 *  tool batch's result carrier with ONE collector named `regroup_` + the
 *  tool-calling message's id (regroup-tool-results.ts:99-111), and that id
 *  exists in no database. A set built only from live ids therefore never
 *  contains them, and the batch content rides back to the summarizer on every
 *  post-restart cut — the exact "restart pays again" shape the
 *  review_20261103:171 fix was after, missed because it reconciled POSITIONS
 *  and left the ID SPACES apart. Measured on conv_20261118223922
 *  (2026-11-22): 247 collectors in the copy, positional rebuild claimed 167
 *  covered ids + 0 collectors against a real ledger of 234 — 67 batches
 *  re-summarized for nothing.
 *
 *  The collector carries the results that belong to its assistant RUN and is
 *  stamped with the same createdAt (regroup-tool-results.ts:109), so "the run
 *  is covered" and "its collector's bytes are covered" are one statement. Two
 *  guards keep the claim inside what the text really carries: the run must be
 *  covered in full, and it must end STRICTLY before the frontier — the prefix
 *  cannot vouch for the tool results trailing its last message. One batch of
 *  under-claim is the honest side of that line (it costs tokens, never
 *  content).
 *
 *  Naming follows the merge rule (regroup-tool-results.ts:61-75): adjacent
 *  assistant messages collapse into the FIRST one, which keeps its id, so the
 *  collector is `regroup_` + the run HEAD's id — the tool_use blocks may live
 *  in a later member (a text-ending turn followed by the scheduler's dispatch
 *  is the shape that makes the history illegal in the first place). */
function positionalLedger(live: AgentMessage[], isCovered: (m: AgentMessage, i: number) => boolean): Set<string> {
  let end = -1
  for (let i = 0; i < live.length; i++) if (isCovered(live[i], i)) end = i
  if (end < 0) return new Set<string>()

  const ids = new Set<string>()
  let runStart = -1
  let runHasUse = false
  let runCovered = true
  const claimRun = (runEnd: number): void => {
    if (runStart >= 0 && runEnd < end && runHasUse && runCovered) ids.add(`regroup_${live[runStart].id}`)
    runStart = -1
    runHasUse = false
    runCovered = true
  }
  for (let i = 0; i <= end; i++) {
    const m = live[i]
    const covered = isCovered(m, i)
    if (covered) ids.add(m.id)
    if (m.role !== 'assistant') {
      claimRun(i - 1)
      continue
    }
    if (runStart < 0) runStart = i
    if (!covered) runCovered = false
    if (m.contentBlocks.some((b) => b.type === 'tool_use')) runHasUse = true
  }
  claimRun(end)
  return ids
}

/** The turn anchor every boundary rule hangs off: the newest user message
 *  that carries text. Tool-result collector messages (role user, tool_result
 *  blocks only) do not count, so a mid-turn ask_user answer never ends the
 *  turn — the same reading lightCompact's Protection 1 uses. −1 when the
 *  history holds no such message (a routine's tool stream): callers then strip
 *  nothing, since without an anchor every block could be the live loop's. */
export function lastTextUserMessageIndex(messages: AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'user' && m.contentBlocks.some((b) => b.type === 'text')) return i
  }
  return -1
}

/** 真实用户回合：用户亲手输入的那条（空文本除外），或只带图片的发送。
 *  与 turn-identity.ts 的 countUserTurns 同一口径——引擎的工具循环把
 *  tool_result 回执也包成 user 角色消息，把它当回合会让保鲜窗退化成
 *  「最后两条消息」：一个回合里跑几轮工具，当前回合的图片就被当过期归档，
 *  模型正看着的图当场变成路径文本。 */
function isRealUserTurn(m: AgentMessage): boolean {
  if (m.role !== 'user') return false
  return m.contentBlocks.some((b) => (b.type === 'text' && b.text.trim().length > 0) || b.type === 'image')
}

function isThinkingBlock(b: ContentBlock): boolean {
  return b.type === 'thinking' || b.type === 'redacted_thinking'
}

function thinkingTextOf(b: ContentBlock): string {
  return b.type === 'thinking' ? (b as { thinking: string }).thinking : ((b as { data?: string }).data ?? '')
}

/** apiMessages-layer elision, sibling of elideTodoWritePairs: an assistant
 *  message behind the turn anchor carrying ONLY thinking — the shape a
 *  max_tokens-truncated reasoning turn leaves (49,152 reasoning tokens, zero
 *  body) — has nothing left to ship once its turn is over, and stripped of its
 *  thinking it would be an empty assistant message the gateway rejects. It is
 *  removed here, before the copy is fixed, so it never enters the dropped-
 *  region summary arithmetic (there is nothing in it to summarize).
 *  Unconditional: no usage level justifies shipping it. The current turn's own
 *  thinking-only message (the thinking-only retry's shape) sits behind no
 *  anchor and stays. Identity-preserving when nothing is dropped. */
export function dropStaleThinkingOnlyTurns(messages: AgentMessage[]): AgentMessage[] {
  const anchor = lastTextUserMessageIndex(messages)
  if (anchor < 0) return messages
  let changed = false
  const kept: AgentMessage[] = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (i < anchor && m.role === 'assistant' && m.contentBlocks.length > 0 && m.contentBlocks.every(isThinkingBlock)) {
      changed = true
      continue
    }
    kept.push(m)
  }
  return changed ? kept : messages
}

/** Archived form of ONE tool_use input, or null when nothing qualifies
 *  (PLAN-compaction-bands 4.4 / M4). Only the argument ECHO is replaced — the
 *  block keeps its id and the message keeps its role structure, so the request
 *  stays wire-valid and result pairing is untouched.
 *
 *  `write.content` / `edit.new_str` / `edit.diff` are recoverable from the
 *  workspace (the file holds the post-call text), so their archive is a
 *  path + size + read pointer. `edit.old_str` is the one irreversible loss:
 *  the disk already holds the NEW text, so the archive keeps a head segment
 *  and says the original is gone. */
export function archivedToolUseInput(tu: ToolUseBlock): Record<string, unknown> | null {
  const input = tu.input as Record<string, unknown> | undefined
  if (!input) return null
  const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
  const head = (s: string): string =>
    s.length <= TOOL_USE_ARG_HEAD_CHARS ? s : s.slice(0, TOOL_USE_ARG_HEAD_CHARS) + '…'
  const path = str(input.file_path)

  if (tu.name === 'write') {
    const content = str(input.content)
    if (!content || content.length <= TOOL_USE_ARG_ARCHIVE_CHARS) return null
    return {
      ...input,
      content: `⟨archived: 原始写入内容 ${content.length} 字符 — 文件 ${path ?? '（未提供路径）'}，需要时用 read 取回当前内容⟩`,
    }
  }

  if (tu.name === 'edit') {
    const next: Record<string, unknown> = { ...input }
    let touched = false
    const oldStr = str(input.old_str)
    if (oldStr && oldStr.length > TOOL_USE_ARG_ARCHIVE_CHARS) {
      next.old_str = `⟨archived: 被替换的原文 ${oldStr.length} 字符，仅保留开头：${head(oldStr)}（原文已不在上下文中）⟩`
      touched = true
    }
    const newStr = str(input.new_str)
    if (newStr && newStr.length > TOOL_USE_ARG_ARCHIVE_CHARS) {
      next.new_str = `⟨archived: 替换文本 ${newStr.length} 字符${path ? ` — 文件 ${path}` : ''}，需要时用 read 取回当前内容⟩`
      touched = true
    }
    const diff = str(input.diff)
    if (diff && diff.length > TOOL_USE_ARG_ARCHIVE_CHARS) {
      next.diff = `⟨archived: diff ${diff.length} 字符${path ? ` — 文件 ${path}` : ' — 涉及文件在工作区'}，需要时用 read 取回改动后的内容⟩`
      touched = true
    }
    return touched ? next : null
  }

  return null
}

export interface ContextCompactorDeps {
  /** mode: 'region' = first build / extension (the input is a raw conversation
   *  region); 'roll' = the accumulated text past the 20K cap is being
   *  consolidated (PLAN-context-summary-structure). */
  runHistorySummary(regionText: string, instruction?: string, mode?: 'region' | 'roll'): Promise<string>
  getMessages(): AgentMessage[]
  /** The refill breaker's state, read live per pass (the engine owns the
   *  tracking object; the compactor only consumes the flag). While true the
   *  summary absorption — first build AND extension — is skipped and the
   *  cached text rides as-is; nano/light/hard/emergency are unaffected. */
  isSummarySuspended?(): boolean
  /** 归档图片时的 OCR 读取（PLAN-0.5.3 二修订，2026-11-29）：返回文件正文，
   *  取不到就 null。宿主由引擎注入（host.ocrImage + 缓存 + 时限）；缺席
   *  （单测/无宿主）时归档只落路径指针。处理失败/抛错一律当 null。 */
  imageOcrText?(path: string): Promise<string | null>
  /** D15 有界文件回填：读取工作区文件当前正文（宿主注入 host.readFile）。
   *  缺席（单测/无宿主）时回填整臂不参与，旧行为不变。处理失败/抛错一律当
   *  null（文件被删、越界、二进制）。 */
  readWorkspaceFile?(path: string): Promise<string | null>
  /** Reconcile the executor's read-before-write ledger after a cut: every
   *  successful read path still present in the pre-cut copy is re-seeded so
   *  the summary's "already read" inventory and the live gate agree (after a
   *  restart the in-memory ledger starts empty even though the summary says
   *  the files were read). */
  reconcileReadLedger?(paths: string[]): Promise<void> | void
}

export class ContextCompactor {
  static readonly HARD_TRUNCATE_MIN_REMAINING = 10_000

  /** Explicit nano picks (`mandateToolResultIds`; the retired
   *  `context_compact` tool's `free_results` was its only production caller),
   *  PLAN-context-compact-tool D3b. A mandated id compresses EVERY request
   *  regardless of the fit gate and tier caps, so the placeholder the model
   *  asked for is stable. Cleared with the conversation (engine reset).
   *
   *  There is deliberately no "already archived" set beside it (W2 of
   *  PLAN-nano-light-trigger-merge, 2026-11-09): the plan is a pure function
   *  of the copy, so every request re-derives the same placeholders from the
   *  full-text source and the wire copy is byte-stable between frontier
   *  advances. The retired one-shot marks made each archive live exactly one
   *  request — the next build re-shipped the full text and broke the provider
   *  prefix cache again. */
  private mandatedCompressIds = new Set<string>()
  /** Record ids already validated against TIER3 / protection window / existence. */
  mandateToolResultIds(ids: string[]): void {
    for (const id of ids) this.mandatedCompressIds.add(id)
  }
  /** Conversation reset — new history has no old ids to name. */
  clearMandatedToolResultIds(): void {
    this.mandatedCompressIds.clear()
  }
  // ── Epoch state (PLAN-compaction-epoch) ──────────────────────────────
  // The frozen base IS the product: its bytes are what ships, request after
  // request, until one predicate (`price > T`) cuts. Everything the retired
  // ledgers bought by re-deriving ("once archived, always archived") is now
  // structural: a placeholder baked into `epochBase` can never be re-inflated
  // because the base is never re-derived from the live transcript.
  private epochBase: AgentMessage[] | null = null
  /** How much of the live transcript `epochBase` covers; the copy is
   *  `epochBase ++ live[epochStart..]` (with the structural wedge reapplied to
   *  the seam so regroup/elide/thinking rules hold across it). */
  private epochStart = 0
  /** The live message id that closed the base at bake time. The id anchor (not
   *  the index) is the integrity check: a list that shifted under us (rewind,
   *  delete) breaks the anchor and forces a rebuild instead of silently
   *  concatenating the wrong tail. */
  private epochAnchorId: string | null = null
  /** Request ordinal of the last cut — observation only (the log line). */
  private epochCutAt = -1
  private epochCounter = 0

  /** Conversation reset — the base was another history's bytes. */
  clearEpoch(): void {
    this.epochBase = null
    this.epochStart = 0
    this.epochAnchorId = null
    this.epochCutAt = -1
  }

  /** The structural wedge: normalizations that every request applies at
   *  assembly time (images, thinking-only turns, tool_result adjacency, and —
   *  only when a frozen base is being baked — settled todo pairs). Cheap
   *  enough to run unconditionally, and it is what makes the seam between a
   *  frozen base and the live tail legal on the wire.
   *
   *  `elideTodos` is the one arm that is NOT byte-neutral across requests:
   *  keeping only the newest todo_write pair retires the pair that WAS the
   *  newest on the previous request, rewriting bytes the provider already
   *  cached. Measured 2026-12-06: one such elision at msg#51 re-billed 86.5K
   *  tokens (cached 152,064 → 65,536); three events were 7.8% of all missed
   *  prompt tokens. So it runs ONLY when the head moves anyway (initial bake /
   *  a cut): the frozen base is elided once, and between cuts the live tail
   *  keeps every pair it accumulates. The next bake retires them all at once,
   *  at a moment whose prefix is new regardless. */
  private structuralWedge(messages: AgentMessage[], elideTodos: boolean): AgentMessage[] {
    if (messages.length === 0) return messages
    const normalized = dropStaleThinkingOnlyTurns(messages.map(stripToolResultImages))
    const elided = elideTodos ? elideTodoWritePairs(normalized) : normalized
    return regroupToolResults(elided)
  }

  /** The copy this request will ship: the frozen base plus the live tail.
   *  Identity when nothing was appended — the SAME array, so the bytes the
   *  provider sees are literally the bytes it saw last time.
   *
   *  The base's last element is always a real live message (synthetics ride at
   *  the FRONT of the compensation block), so the seam is re-wedged as
   *  `[base.last, ...tail]` and the result spliced back — that keeps regroup's
   *  adjacency rule and the thinking anchor spanning the boundary. The seam
   *  wedge deliberately does NOT elide todo pairs: an elision here would
   *  rewrite the frozen prefix the provider is about to match (see
   *  structuralWedge). The base may therefore keep one todo_write pair that a
   *  tail pair supersedes; both stay until the next cut, which is paid for at
   *  a prefix that is new anyway. */
  /** 提问不停车（2027-01-01）顺带修的通行缺陷：synthetic 占位符的原位替换
   *  （addToolResult 的 mirror identity 契约）产出**新的消息对象**，而 epoch
   *  冻结 base 与 live 共享的是**旧对象**——替换落在 base 区（live 下标 <
   *  epochStart）时，后续 assembleCopy 永远读回 stale 占位符，模型永远看不到
   *  真实答案。外部改写消息对象后调用本方法：改写位在 base 区 → clearEpoch
   *  （下次 build 从 live 重冻结；改写位本身就使前缀缓存自该处失效，clear 不
   *  引入额外 re-bill）；改写位在 tail 区或无 epoch → 不动（assembleCopy 本来
   *  就从 live 读尾）。 */
  noteMessageRewrite(msg: AgentMessage): void {
    if (this.epochBase === null) return
    const live = this.deps.getMessages()
    const idx = live.indexOf(msg)
    if (idx !== -1 && idx < this.epochStart) this.clearEpoch()
  }

  assembleCopy(): AgentMessage[] {
    const live = this.deps.getMessages()
    if (this.epochBase !== null) {
      const shifted = live.length < this.epochStart || (this.epochStart > 0 && live[this.epochStart - 1]?.id !== this.epochAnchorId)
      if (shifted) this.clearEpoch()
    }
    if (this.epochBase === null) {
      const base = this.structuralWedge(live, true)
      this.epochBase = base
      this.epochStart = live.length
      this.epochAnchorId = live.length > 0 ? live[live.length - 1].id : null
      return base
    }
    if (live.length === this.epochStart) return this.epochBase
    const head = this.epochBase.slice(0, -1)
    const boundary = this.epochBase[this.epochBase.length - 1]
    const tail = live.slice(this.epochStart)
    const wedged = this.structuralWedge(boundary === undefined ? tail : [boundary, ...tail], false)
    return boundary === undefined ? wedged : [...head, ...wedged]
  }

  /** Price the copy. Full copies price through the wire anchor when one is
   *  available (priceFullCopy), so the trigger and the cut targets speak the
   *  provider's own units. */
  private priceCopy(copy: AgentMessage[], overhead: number): number {
    return this.priceFullCopy(copy, overhead)
  }

  /** THE request-path reader: price the copy the next request would ship.
   *  (The retired growth-sample bookkeeping lived here; the floor ladder
   *  needs no observed curve — its landing is a closed form on `y`.) */
  priceRequest(copy: AgentMessage[], overhead: number): number {
    return this.priceCopy(copy, overhead)
  }
  /** History-summary cache. `firstKeptId` is the persisted COVERAGE FRONTIER
   *  (the newest message the text covers — historical field name, opaque to
   *  every consumer). `covered` is the in-memory id set the text actually
   *  covers: light drops HOLES (whole tool cycles) and protection releases
   *  drop messages BEHIND the frontier later, so a position slice cannot tell
   *  covered from new — only the set can. Not persisted (the frontier id is);
   *  a rehydrate rebuilds it positionally over the FULL live transcript from that
   *  frontier, NOT over the current cut's dropped region (see cacheCovered). */
  private historySummary: { firstKeptId: string; text: string; covered?: Set<string> } | null = null
  /** Dropped-but-unrepresented transcript, carried ACROSS cuts (D6's 跨切割
   *  累积). Under the epoch a cut derives the next base from the previous one,
   *  so a message an earlier cut dropped is GONE from the copy — `dropped` can
   *  only ever describe this cut's slice. The pre-epoch pipeline got the
   *  accrual for free: lightCompact re-dropped the transcript's older half on
   *  every request, so its `dropped` grew monotonically and the
   *  `SUMMARY_NARRATIVE_MIN_CHARS` gate eventually opened. Without this carrier
   *  the gate can never open after the first epoch and every later drop is
   *  silently unrepresented (only user-text replays survive).
   *
   *  Read (never written) by injectHistorySummaryInto; committed by directCut
   *  AFTER the cut is judged to have landed — a cut that no-ops ships the
   *  untruncated copy, so nothing was really dropped and nothing may accrue.
   *  Cleared when the cache is reset (seedHistorySummary). */
  private droppedSinceSummary: AgentMessage[] = []
  /** User messages the last injectHistorySummary pass replayed verbatim —
   *  read by the engine to populate the compaction event's counter. */
  lastInjectReplayCount = 0
  /** 1 when the last pass produced a dropped-read reminder message, 0
   *  otherwise — the request path reads it to tag the compaction event's
   *  strategies without re-deriving the composition from array lengths. */
  lastReminderCount = 0
  /** D14 observation: ids of user messages the last inject replayed verbatim.
   *  Replays keep the original id, so this set is what separates the
   *  compensation band from ordinary user text. */
  private lastReplayIds = new Set<string>()
  /** D14 observation: ids light replaced with text-only skeletons this cut. */
  private lastSkeletonIds = new Set<string>()
  /** The last nanoCompact decision (W3 observability). Written on every pass —
   *  prewarm's simulation included — and read by the engine IMMEDIATELY after
   *  its own synchronous call, so the two can never interleave. */
  lastNanoArchive: NanoArchiveStats | null = null
  /** Whether the last inject pass landed an explicit handover note (`notes`,
   *  formerly the `context_compact` tool's) — read by the caller for its
   *  notesKept. Reset at every inject; a `notes`-less pass always reads false. */
  lastNotesLanded = false
  /** Guards overlapping prewarm runs (post-turn / manual): two concurrent LLM
   *  summaries for the same frontier are pure waste. */
  private prewarmInFlight = false

  constructor(private deps: ContextCompactorDeps) {}

  /** The fixed overhead (system prompt + tool schemas + state block) the last
   *  real request build priced. prewarmBody's simulation must truncate in the
   *  SAME units the next build will: the fit walks are overhead-sensitive, so
   *  a 0-overhead simulation promises drops the request never materializes
   *  (or covers fewer ids than the request sheds) — the old bimodal walk
   *  landed on the guard floor either way and hid the divergence. Set by
   *  prepareLoopRequest on every build; 0 until the first request (manual
   *  /compact on a fresh session), where the cache-hit branch absorbs the
   *  drift. */
  lastRequestOverhead = 0

  contextTokens(messages?: AgentMessage[], fixedOverhead = 0): number {
    // The shared estimator (engine/context-estimate.ts) carries the contract:
    // a real inputTokens report anchors the number, the tail appended since is
    // estimated CJK-aware, and the full heuristic guards a stale baseline.
    return contextTokensOf(messages ?? this.deps.getMessages(), fixedOverhead)
  }

  // ── Copy-price calibration ───────────────────────────────────────────
  // copyTokensOf's heuristic misprices the provider's tokenizer by a few
  // percent, and the slant MOVES with the content mix — CJK-dense AGENTS.md
  // under-priced ~1.7% on one request and ~4.4% on the next
  // (conv_20261120152212: the model was told 112K against a 117,168 wire).
  // Every estimated surface (the gauge, the compaction event's before/after)
  // then disagrees with every measured one (the ring's anchor, the message
  // stats row) by that slop. The provider's own usage report is the ground
  // truth, and it lands after every request — so the LAST report calibrates
  // the next estimate: ratio = wire / raw estimate, clamped, applied by
  // copyTokens(). One request to converge, self-correcting on every content
  // shift; not persisted (the first request of a session estimates uncalibrated
  // and immediately re-learns).

  /** wire / raw-copy-estimate from the most recent measured request. */
  private copyCalibration = 1

  /** Read-only view of the applied factor (bounded by the module-scope
   *  COPY_CALIBRATION_MIN/MAX) — the engine logs it alongside the raw/wire
   *  pair so production can be audited the way the replay probe is. */
  get copyCalibrationFactor(): number {
    return this.copyCalibration
  }

  /** Absorb the latest measured wire against the raw copy estimate that was
   *  shipped (engine: lastBuildCopyEstimate). Non-finite / non-positive ratios
   *  are ignored — a request without a usage report must not reset a learned
   *  factor. Outliers are bounded by the constants above rather than dropped:
   *  the next request's report re-learns the factor in one round. */
  setCopyCalibration(ratio: number): void {
    if (!Number.isFinite(ratio) || ratio <= 0) return
    this.copyCalibration = Math.min(COPY_CALIBRATION_MAX, Math.max(COPY_CALIBRATION_MIN, ratio))
  }

  /** The copy's price IN WIRE UNITS: copyTokensOf scaled by the learned
   *  factor. This is the number every display surface quotes — the gauge
   *  section, the compaction event's before/after — so "what the model is
   *  told", "what the ring projects after a cut" and "what the provider
   *  measures" converge on one value instead of straddling a 2–5% slop. */
  copyTokens(messages: AgentMessage[], fixedOverhead = 0): number {
    return Math.round(copyTokensOf(messages, fixedOverhead) * this.copyCalibration)
  }

  // ── Wire anchor (PLAN-compaction-fit-line M1) ──────────────────────────
  // The heuristic + learned ratio re-prices the whole copy every request, and
  // its error is PER-REQUEST VARIANCE: the content mix swings against a single
  // lagging ratio (review_20261122 — one session pinned 40/40 requests at the
  // old floor cutting at ~47% of the real window, another hit the ceiling with
  // 7/40 under-reads into D12's overflow direction). The provider's own
  // input_tokens report prices the shipped prefix EXACTLY, and within an epoch
  // the shipped prefix is byte-stable (frozen base + append-only tail), so the
  // last report in the copy anchors everything it covered: only the suffix
  // after the report-bearing message is estimated.
  //
  // Validity is POSITIONAL, not tracked: a report anchors only from
  // `epochBase.length` upward — the live-tail region appended AFTER the
  // current base materialized. A report inside the base covers a pre-cut (or
  // pre-rehydrate) prefix that no longer exists, and every cut advances
  // `epochStart` past all report-bearing messages, so the first build after a
  // cut finds nothing anchorable and falls back until its own response
  // blesses the new base. Index shifts from wedge drops/reorders can only
  // push the anchor's index below the bound — the failure direction is always
  // the fallback, never a wrong price.
  //
  // Accepted residuals, both bounded and one-shot: the report carries the
  // SHIPPED request's fixed overhead (state-block drift between requests —
  // the gauge section and nudges, tens of tokens), and a one-time wedge delta
  // (todo-pair supersede) mis-prices by exactly the bytes the prefix cache
  // also re-bills. `fixedOverhead` is deliberately NOT added here — it is
  // inside the report; the learned ratio scales the suffix only.
  //
  // Scope: FULL copies only (priceRequest / directCut's priceBefore / the
  // prewarm gate / display payloads). The step
  // executors keep the plain heuristic `copyTokens` — their working lists are
  // prefix-rewritten (nano archives tail-region results ahead of the anchor),
  // where the report would over-price and push the pass to over-cut.
  priceFullCopy(copy: AgentMessage[], overhead: number): number {
    const anchored = this.anchoredCopyPrice(copy)
    return anchored ?? this.copyTokens(copy, overhead)
  }

  private anchoredCopyPrice(copy: AgentMessage[]): number | null {
    if (this.epochBase === null) return null
    for (let i = copy.length - 1; i >= this.epochBase.length; i--) {
      const report = copy[i].inputTokens
      if (report && report > 0) {
        const suffix = copyTokensOf(copy.slice(i + 1), 0) * this.copyCalibration
        return Math.round(report + suffix)
      }
    }
    return null
  }

  /** Largest keepStart whose kept tail fits `thresholdTokens` under the
   *  estimate plus fixed overhead — i.e. the cut retains as MUCH history as
   *  the threshold allows — bounded by the minimum-retention guards: the kept
   *  tail never holds fewer than the last MIN_USER_TURNS user turns and
   *  MIN_KEEP messages, and when even that floor cannot fit the threshold the
   *  floor still wins (cut to it anyway; whatever remains over the line is the
   *  emergency strip's problem, never a reason to no-op the whole pass).
   *  Shared by hardTruncate (a directed step inside a cut) and
   *  emergencyTruncate (threshold 0.6× the provider's named limit).
   *
   *  `scale` converts the heuristic suffix sum into the threshold's units. A
   *  cut's target is priced in CALIBRATED copy units (copyTokens), while the
   *  contributions are raw char-heuristics; when the heuristic over-reads (the
   *  thinking-heavy shape) a bare comparison drops more than needed. scale=1
   *  reduces to the additive form emergencyTruncate relies on — its overhead
   *  already carries the gap. */
  private fitKeepStart(messages: AgentMessage[], thresholdTokens: number, overhead: number, scale = 1): number {
    // Guards are a MINIMUM retention, so the LARGEST keepStart they permit is
    // the more restrictive of the two floors. The old Math.max made MIN_KEEP a
    // maximum retention and let a long tool tail evict both last user turns.
    let guardMax = messages.length - MIN_KEEP
    let userTurnsFound = 0
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        userTurnsFound++
        if (userTurnsFound >= MIN_USER_TURNS) {
          guardMax = Math.min(guardMax, i)
          break
        }
      }
    }
    if (guardMax <= 0) return 0

    // Walk from "keep everything" up to the first fitting tail. Contributions
    // are per-message additive (the same rule estimateMessagesTokens applies),
    // so a running suffix sum prices each candidate in O(1) — O(n) total. The
    // old loop broke on the first fit and DECREMENTED on a miss; since a
    // smaller keepStart only grows the tail, that walk was bimodal: the guard
    // floor fitting → cut to the floor (~10 messages against a now-retired
    // 0.9× fit gate, a utilization cliff); it not fitting → keepStart ran to 0
    // and the caller no-opped the entire pass.
    const contributions = messages.map((m) => this.contributionOf(m))
    let tail = contributions.reduce((a, b) => a + b, 0)
    let keepStart = 0
    while (keepStart < guardMax && tail * scale + overhead > thresholdTokens) {
      tail -= contributions[keepStart]
      keepStart++
    }
    return keepStart
  }

  /** Include the assistant message a kept leading tool_result block pairs with.
   *  Without this, the OpenAI API rejects the request with "insufficient tool
   *  messages following tool_calls". */
  private includePairedToolUses(messages: AgentMessage[], keepStart: number): number {
    const firstKept = messages[keepStart]
    if (firstKept?.role === 'user' && firstKept.contentBlocks.some((b) => b.type === 'tool_result')) {
      const orphanedResultIds = new Set(
        firstKept.contentBlocks.filter((b): b is ToolResultBlock => b.type === 'tool_result').map((b) => (b as ToolResultBlock).tool_use_id),
      )
      for (let i = keepStart - 1; i >= 0; i--) {
        if (messages[i].role !== 'assistant') continue
        const hasMatchingToolUse = messages[i].contentBlocks.some((b) => b.type === 'tool_use' && orphanedResultIds.has(b.id))
        if (hasMatchingToolUse) {
          return i
        }
      }
    }
    return keepStart
  }

  /** Directed step: drop the oldest prefix until the copy fits `targetTokens`
   *  (calibrated copy units). No trigger of its own — the epoch predicate
   *  already decided a cut is happening, and this step only runs when nano +
   *  thinking + light could not reach the target. */
  hardTruncate(messages: AgentMessage[], targetTokens: number, fixedOverhead = 0): AgentMessage[] {
    if (messages.length <= MIN_KEEP) return messages

    const price = this.copyTokens(messages, fixedOverhead)
    if (price <= targetTokens) return messages

    // The walk below estimates the remaining content in char-heuristic units,
    // which never counts the fixed overhead (system prompt + tool schemas).
    // Re-add that overhead so the kept window actually lands under the
    // real-token target instead of over-retaining — and scale the heuristic
    // suffix into the calibrated units the target speaks.
    const heuristicTotal = this.estimateTokens(messages)
    const overhead = Math.max(0, price - heuristicTotal)
    const scale = heuristicTotal > 0 && price < heuristicTotal ? price / heuristicTotal : 1

    const keepStart = this.fitKeepStart(messages, targetTokens, overhead, scale)
    if (keepStart === 0) return messages

    const pairedStart = this.includePairedToolUses(messages, keepStart)
    const truncated = messages.slice(pairedStart)
    const dropped = messages.length - truncated.length
    console.log(`[AgentEngine] hardTruncate: dropped ${dropped}/${messages.length} oldest messages ` + `(copy ${price} → target ${Math.round(targetTokens)})`)
    return truncated
  }

  /** Forced cut for a provider "context length exceeded" rejection (the 0.4.1
   *  report: the ring said 35% while the model refused the request). The
   *  trigger estimates above missed the overflow — that is WHY the request
   *  went out oversized — so their thresholds are ignored here: drop the
   *  oldest whole messages, then strip, oldest first and in this order:
   *  tool_result bodies to a short prefix + tool_result_search pointer
   *  (phase 2), whole thinking blocks (2b), giant tool_use string params
   *  (2c, review_20261028 中4) — until the estimate fits. Pairing is
   *  untouched — the placeholder keeps the tool_use_id, so the request stays
   *  well-formed. Operates on the API copy only; this.messages is never
   *  touched. */
  emergencyTruncate(messages: AgentMessage[], hardLimit: number, fixedOverhead = 0): AgentMessage[] {
    if (hardLimit <= 0) return messages
    const target = Math.floor(hardLimit * 0.6)
    const estimated = this.contextTokens(messages, fixedOverhead)
    if (estimated <= target) return messages

    const heuristicTotal = this.estimateTokens(messages)
    const overhead = Math.max(0, estimated - heuristicTotal)

    let working = messages
    const keepStart = this.includePairedToolUses(working, this.fitKeepStart(working, target, overhead))
    if (keepStart > 0) working = working.slice(keepStart)

    // Phase 2, oldest first so the newest results — the ones the turn still
    // needs verbatim — survive longest. Deltas are tracked at text level to
    // avoid re-walking the whole list per strip.
    let total = this.contextTokens(working, fixedOverhead)
    const trimmed = (tr: ToolResultBlock): string =>
      `${tr.content.slice(0, OVERFLOW_STRIP_PREFIX)}\n\n… [上下文超限，正文已裁剪 — 用 tool_result_search 按 tool_result_id=${tr.tool_result_id ?? tr.tool_use_id} 取回全文] …`
    let strippedAny = false
    const stripped = working.map((msg) => msg)
    for (let i = 0; i < stripped.length && total > target; i++) {
      const msg = stripped[i]
      let modified = false
      const blocks = msg.contentBlocks.map((block) => {
        if (block.type !== 'tool_result') return block
        const tr = block as ToolResultBlock
        if (!tr.content || tr.content.length <= OVERFLOW_STRIP_PREFIX) return block
        if (total <= target) return block
        total -= estimateTextTokens(tr.content) - estimateTextTokens(trimmed(tr))
        modified = true
        return { ...tr, content: trimmed(tr) }
      })
      if (modified) {
        stripped[i] = { ...msg, contentBlocks: blocks }
        strippedAny = true
      }
    }

    // Phase 2b — thinking blocks, oldest first (2026-10-24 harness review): in
    // a reasoning marathon the CoT is the single biggest block kind, and phase
    // 2 only touches tool_results — a small-window session whose last MIN_KEEP
    // messages carry big thinking blocks could NEVER be forced under the
    // limit, 400-looping on every retry. Whole-BLOCK removal (never a head
    // cut: Anthropic validates a thinking block's signature against its exact
    // bytes, so a truncated thinking text 400s the request — omitting the
    // block entirely is the legal shape) and only when the message keeps at
    // least one other block, so no message is ever emptied.
    for (let i = 0; i < stripped.length && total > target; i++) {
      const msg = stripped[i]
      if (msg.role !== 'assistant') continue
      if (!msg.contentBlocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')) continue
      if (!msg.contentBlocks.some((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking')) continue
      let delta = 0
      const kept: typeof msg.contentBlocks = []
      for (const b of msg.contentBlocks) {
        if ((b.type === 'thinking' || b.type === 'redacted_thinking') && total - delta > target) {
          delta += estimateTextTokens(b.type === 'thinking' ? (b as { thinking: string }).thinking : (b as { data: string }).data)
          continue
        }
        kept.push(b)
      }
      if (kept.length !== msg.contentBlocks.length) {
        total -= delta
        stripped[i] = { ...msg, contentBlocks: kept }
        strippedAny = true
      }
    }

    // Phase 2c — tool_use giant STRING params, oldest first (review_20261028
    // 中4): the result-side and thinking layers above can both come up short
    // when the overflow itself is a write.content / spawn task that rode into
    // history inside the protection window — no layer below emergency touches
    // tool_use params, so the request would 400 forever. Elide the oversized
    // STRING VALUES only: keys and small values keep the call legible, the
    // tool_use_id keeps result pairing intact, and a shortened string value
    // cannot break JSON structure. The full input still lives in the engine's
    // own history copy and the transcript UI — this trims the API copy of a
    // call that already executed.
    for (let i = 0; i < stripped.length && total > target; i++) {
      const msg = stripped[i]
      if (msg.role !== 'assistant') continue
      if (!msg.contentBlocks.some((b) => b.type === 'tool_use')) continue
      let modified = false
      const blocks = msg.contentBlocks.map((block) => {
        if (block.type !== 'tool_use') return block
        const tu = block as ToolUseBlock
        if (!tu.input || total <= target) return block
        const input: Record<string, unknown> = {}
        let touched = false
        for (const [key, value] of Object.entries(tu.input)) {
          if (typeof value !== 'string' || value.length <= OVERFLOW_TOOL_PARAM_CHARS) {
            input[key] = value
            continue
          }
          const elided = value.length - OVERFLOW_STRIP_PREFIX
          const replacement =
            `${value.slice(0, OVERFLOW_STRIP_PREFIX)}` +
            `\n\n… [上下文超限，该参数在请求副本中截断（约 ${elided.toLocaleString()} 字符省略）——调用已执行，结果见对应 tool_result，写入的文件可在工作区 read 取回] …`
          total -= estimateTextTokens(value) - estimateTextTokens(replacement)
          input[key] = replacement
          touched = true
        }
        if (!touched) return block
        modified = true
        return { ...tu, input }
      })
      if (modified) {
        stripped[i] = { ...msg, contentBlocks: blocks }
        strippedAny = true
      }
    }

    if (strippedAny) {
      console.log(
        `[AgentEngine] emergencyTruncate: stripped oldest tool_result/thinking/tool_use-param content for a ${hardLimit}-token provider limit (context now ~${Math.max(0, Math.round(total))})`,
      )
      return stripped
    }
    return working
  }

  getHistorySummary(): { firstKeptId: string; text: string } | null {
    // The covered-id set is internal bookkeeping — never ships in the
    // compaction event (Sets do not survive the IPC round-trip).
    const cache = this.historySummary
    return cache ? { firstKeptId: cache.firstKeptId, text: cache.text } : null
  }

  seedHistorySummary(text?: string, frontierId?: string): void {
    this.historySummary = text && frontierId ? { firstKeptId: frontierId, text, covered: undefined } : null
    // The accrued drops belonged to the previous cache's ledger: a rehydrated
    // text covers a region rebuilt from the frontier over the LIVE TRANSCRIPT
    // (cacheCovered), so carrying the old list would double-count regions the
    // new text may already describe.
    this.droppedSinceSummary = []
  }

  /** Request-path entry (prepareLoopRequest). If a prewarm is in flight, wait
   *  it out first: the prewarm computed its frontier with the very same
   *  directed cut, so one LLM round-trip of waiting lands this
   *  pass in the stable-frontier cache hit below instead of racing a second
   *  concurrent summarization call — and the user's next message tends to
   *  land inside the prewarm's window, which is why the prewarm exists
   *  (review0924 M2). The prewarm itself calls injectHistorySummaryInto
   *  directly, so the wait can never self-deadlock. */
  async injectHistorySummary(original: AgentMessage[], truncated: AgentMessage[], instruction?: string): Promise<AgentMessage[]> {
    if (this.prewarmPromise) await this.prewarmPromise.catch(() => {})
    return this.injectHistorySummaryInto(original, truncated, instruction)
  }

  /** The summary REGION a cut must consider: the carrier's older drops first
   *  (chronological), then this cut's newly-dropped messages. Read-only — the
   *  carrier is committed by directCut once the cut is known to have landed. */
  private accruedRegion(dropped: AgentMessage[]): AgentMessage[] {
    if (this.droppedSinceSummary.length === 0) return dropped
    const seen = new Set(this.droppedSinceSummary.map((m) => m.id))
    const fresh = dropped.filter((m) => !seen.has(m.id))
    return fresh.length > 0 ? [...this.droppedSinceSummary, ...fresh] : this.droppedSinceSummary
  }

  /** Commit a LANDED cut's drops into the carrier: everything the shipped copy
   *  no longer holds, minus what the summary text really covers (the same
   *  ledger discipline as the coverage claim — an id may only leave the
   *  carrier when an LLM actually saw it). Synthetics carry no transcript
   *  identity and never accrue. */
  private commitDroppedAccrual(copy: AgentMessage[], shipped: AgentMessage[]): void {
    const kept = new Set(shipped.map((m) => m.id))
    const covered = this.historySummary?.covered ?? new Set<string>()
    const seen = new Set<string>()
    const next: AgentMessage[] = []
    for (const m of [...this.droppedSinceSummary, ...copy]) {
      if (kept.has(m.id) || covered.has(m.id) || seen.has(m.id) || isSyntheticMessage(m)) continue
      seen.add(m.id)
      next.push(m)
    }
    this.droppedSinceSummary = next.length > SUMMARY_ACCRUED_MESSAGES_CAP ? next.slice(-SUMMARY_ACCRUED_MESSAGES_CAP) : next
  }

  /** Land a summary text, rolling it (one re-summarization of the whole text)
   *  when it exceeds HISTORY_SUMMARY_MAX_CHARS — the summary rides the API
   *  copy after hardTruncate, so nothing else will ever compress it
   *  (review_20260929 低3). Returns null when the roll fails: the caller keeps
   *  its previous cache state and must NOT absorb the new coverage into the
   *  ledger (the 中3 rule — the ledger may only claim what the landed text
   *  really carries). */
  private async cappedSummaryText(text: string, instruction?: string): Promise<string | null> {
    if (text.length <= HISTORY_SUMMARY_MAX_CHARS) return text
    console.log(`[AgentEngine] history summary over cap (${text.length} > ${HISTORY_SUMMARY_MAX_CHARS} chars) — rolling it`)
    // mode 'roll': the input is the accumulated summary chain, not a raw
    // region — the roll prompt consolidates sections instead of re-compressing.
    const rolled = await this.deps.runHistorySummary(text, instruction, 'roll')
    return rolled || null
  }

  /** Compose an explicit handover note (`notes`; formerly the retired
   *  `context_compact` tool's, PLAN-context-compact-tool D5) onto a summary
   *  text BEFORE the cap: the
   *  merged text is what gets rolled, so a roll re-writes note and summary
   *  together. `notes` lands VERBATIM (【交接笔记】 section) — never through
   *  the summarizer. The cap applies with or without a note (an oversized
   *  FIRST summary rolls exactly as before); null = nothing to land (roll
   *  failure): the caller keeps its previous state. */
  private async composeWithNotes(base: string | null, notesSection: string | null, instruction?: string): Promise<string | null> {
    if (base === null && notesSection === null) return null
    const merged = notesSection ? (base ? `${base}\n\n${notesSection}` : notesSection) : base
    return this.cappedSummaryText(merged as string, instruction)
  }

  /** D9 failure arm: summarize a dropped region with up to 3 attempts.
   *  Attempt 0 sees the full region. A failed/empty/thrown response drops the
   *  OLDEST messages by token gap (the retry sees the newest ~60%, then ~60%
   *  of that) and tries again — an input-too-long failure is recovered by
   *  summarizing less, not by giving up. The ledger follows the SMALLER build
   *  (`buildRegionSuffix`), so nothing is stamped covered that the summarizer
   *  never saw; the dropped-but-unbuilt older rounds stay uncovered and accrue
   *  for the next cut. Three consecutive failures fuse this cut: the caller
   *  keeps its previous summary state, and the next cut retries from scratch
   *  (the existing roll-failure semantics). */
  private async summarizeRegion(
    region: AgentMessage[],
    instruction?: string,
  ): Promise<{ text: string; coveredIds: string[] } | null> {
    let built = buildDroppedRegionText(region)
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!built.text.trim()) return null
      let text = ''
      try {
        text = await this.deps.runHistorySummary(built.text, instruction, 'region')
      } catch (err) {
        console.warn('[AgentEngine] history summary attempt threw:', err)
        text = ''
      }
      if (text) return { text, coveredIds: built.coveredIds }
      if (attempt === 2) break
      const cap = Math.floor(estimateTextTokens(built.text) * 0.6)
      let smaller = buildRegionSuffix(region, Math.max(500, cap))
      if (!smaller.text.trim() && region.length > 1) {
        // A single newest message can outweigh the cap on its own. Progress
        // still means dropping the oldest round, so take the next-shorter
        // suffix even when it exceeds the nominal cap.
        smaller = buildDroppedRegionText(region.slice(1))
      }
      if (!smaller.text.trim() || smaller.text === built.text) break
      built = smaller
    }
    return null
  }

  private async injectHistorySummaryInto(
    original: AgentMessage[],
    truncated: AgentMessage[],
    instruction?: string,
    notes?: string,
    opts?: {
      bypassBreaker?: boolean
      carryReminder?: string | null
      /** The cut's landing promise. When set, the replay arm is sized to the
       *  room the steps actually left (`target − price(truncated)`) instead of
       *  the flat budget, so the block cannot undo the cut's depth. */
      targetTokens?: number
      overhead?: number
      /** D12 source tiering: who demanded this cut. `manual` bypasses the
       *  narrative bar unconditionally (the user asked), `tool` bypasses it
       *  only with an instruction (the model paid with intent), `overflow`
       *  skips the call entirely (a provider 400 is no moment to spend a
       *  round-trip — the region accrues and the next cut absorbs it), and
       *  `passive` must clear the bar. */
      source?: 'passive' | 'manual' | 'tool' | 'overflow'
      /** D15: prepared file-backfill entries, already fitted to the budget and
       *  filtered against the kept tail. They ride the compensation region
       *  after the reminder, immediately before the kept tail. */
      fileBackfill?: FileBackfillEntry[]
    },
  ): Promise<AgentMessage[]> {
    const notesSection = notes?.trim() ? `【交接笔记】\n${notes.trim()}` : null
    // Did the note actually ride the landed text?
    this.lastNotesLanded = false
    // The dropped region is the EXACT set difference: everything the pre-pipeline
    // copy holds that the kept tail does not. The old arithmetic
    // (lightCompacted.length - truncated.length) measured only hard's share, so
    // whenever light was the active layer — every long tool session, where it
    // dropped 618 of 806 messages per request while hard dropped 0 — the summary
    // AND the user replays were both skipped wholesale: the model lost the region
    // with zero compensation (conv_20260927170026, 2026-09-29).
    const keptIds = new Set(truncated.map((m) => m.id))
    // Synthetic messages are not droppable material: a new base is derived from
    // the previous one, so the old summary/reminder ride in `original`. The
    // summary text is re-derived from `this.historySummary` and the reminder is
    // carried explicitly (opts.carryReminder) — letting either fall into
    // `dropped` would summarize a summary and re-count pointer lines as reads.
    const dropped = original.filter((m) => !keptIds.has(m.id) && !isSyntheticMessage(m))
    // The task contract is re-derived from the LIVE transcript, not from the
    // copy: light's user-text shells still carry the words, but a hard prefix
    // cut (or an old epoch) can have scrolled the FIRST user message out of
    // the copy entirely — the live list always holds it, and the bytes are
    // deterministic across cuts (the cache prefix stays put).
    const taskContract = this.taskContractText()
    // Cross-cut accrual (D6): the summary REGION is this cut's drops PLUS the
    // drops earlier cuts could not absorb. `dropped` alone is always just one
    // cut's slice under the epoch (the next base is derived from the previous
    // one), so building the region from it would leave every later drop
    // unrepresented forever — see `droppedSinceSummary`. Replays, the read
    // reminder and the frontier stay on `dropped`: those are per-cut
    // compensation and the base already carries the older ones.
    const region = this.accruedRegion(dropped)
    this.lastInjectReplayCount = 0
    this.lastReminderCount = 0
    if (dropped.length === 0) {
      // Nothing of the transcript left the copy — but a base carries its own
      // compensation block, and those messages are synthetic (excluded from
      // `dropped` above). A cut that cannot move the price (hard off, or the
      // floors hit) still has to ship them: filtering them out here would
      // silently delete the record of every region an earlier cut removed.
      // Re-prepending the SAME objects also keeps the bytes stable.
      const carried = original.filter((m) => isSyntheticMessage(m) && !keptIds.has(m.id))
      const backfill = makeFileBackfillMessages(opts?.fileBackfill ?? [])
      if (carried.length === 0 && backfill.length === 0) return truncated
      return [...carried, ...backfill, ...truncated]
    }

    // The coverage frontier is the NEWEST dropped message: the cached text
    // covers everything dropped so far, and the next pass's newly-dropped slice
    // is whatever lands after this id. (light drops HOLES — whole tool cycles —
    // not a clean prefix, so the old frontier = truncated[0].id pinned itself to
    // the first surviving non-cycle message: the cache hit its reuse branch
    // forever and never extended — the marathon's 683-char summary sat
    // un-extended for 29h across ~300 drop passes. Serialized under the
    // historical `firstKeptId` name; every consumer treats it as an opaque id.)
    const frontierId = dropped[dropped.length - 1].id

    // The compensation block (user replays + read reminder) is injected as the
    // copy's PREFIX, so any drift in it shifts every kept message behind it and
    // invalidates the cached tail — a far larger penalty than the block's own
    // size. In the epoch design the block is baked into the frozen base, so the
    // stability question is answered structurally: a base is built once and
    // never re-derived, and the next cut carries the prior pointer lines
    // forward (mergeReminderText) instead of recomputing the whole set.
    //
    // The dropped region's user words ride the copy verbatim (budget-capped) —
    // the summary paraphrases, the intent stays quotable. The budget is the
    // room the cut left when a target is known (directCut aims the steps lower
    // by the same reserve, so the two agree); the legacy callers pass none and
    // keep the flat budget.
    const replayBudget =
      opts?.targetTokens == null
        ? USER_REPLAY_BUDGET_TOKENS
        : Math.max(0, Math.min(USER_REPLAY_BUDGET_TOKENS, Math.round(opts.targetTokens) - this.copyTokens(truncated, opts.overhead ?? 0)))
    const replays = collectUserReplays(dropped, replayBudget)
    // The dropped region's calls ride back as pointer lines — the discovery
    // half of the compensation (the retrieval half is the persisted
    // tool_results table + tool_result_search). The candidate pool is the
    // PRE-CUT copy, not the id-difference `dropped`: light replaces an
    // assistant message with a text-only shell that KEEPS its id, so the
    // dropped cycle's tool_use lives in a message the tail still holds. The
    // visibility filter (result still in the tail?) is the real predicate —
    // whole-cycle drops and hard-truncated prefixes both surface, kept calls
    // and nano placeholders both stay out.
    const reminderText = mergeReminderText(opts?.carryReminder ?? null, buildDroppedReadReminder(original, truncated))
    // Forensic inventory: rides inside the summary when one lands, or as its
    // own synthetic message under plain truncation. Carried across cuts like
    // the reminder so a summary extension never loses earlier files/failures.
    const forensicText = mergeForensicManifest(
      forensicManifestTextOf(original),
      buildForensicManifest(original, truncated),
    )
    this.lastInjectReplayCount = replays.length
    this.lastReplayIds = new Set(replays.map((m) => m.id))
    this.lastReminderCount = reminderText !== null ? 1 : 0
    const withCompensation = (summaryText: string | null, covered?: Set<string>): AgentMessage[] => [
      ...(taskContract !== null ? [makeTaskContractMessage(taskContract)] : []),
      ...replays,
      ...(summaryText !== null
        ? [makeHistorySummaryMessage(summaryText, covered ? buildSummaryCoverageHeader(region, covered) : null, forensicText)]
        : forensicText !== null
          ? [makeForensicManifestMessage(forensicText)]
          : []),
      ...(reminderText !== null ? [makeDroppedReadReminderMessage(reminderText)] : []),
      ...makeFileBackfillMessages(opts?.fileBackfill ?? []),
      ...truncated,
    ]
    const cache = this.historySummary

    // The coverage the CACHED text claims (PLAN-context-summary-structure):
    // the in-memory ledger when present, else a positional rebuild over the
    // LIVE TRANSCRIPT — never over this cut's `region`. On a restart the epoch
    // base is gone (D11), so the copy is rebuilt from the whole history, and
    // `region` is only the slice THIS cut dropped; the persisted frontier names
    // the newest message a PREVIOUS session's summary covered. Looking that id
    // up in `region` returns −1 → slice(0, 0) → EMPTY ledger → the entire old
    // region re-summarized (3 extra LLM calls measured in conv_20261117170141,
    // review_20261122.md §2). The coverage line must never state more than the
    // landed text really covers; an empty set (notes-only landing, an
    // unresolvable frontier) renders no line.
    const cacheCovered = (): Set<string> | undefined => {
      if (!cache) return undefined
      if (cache.covered) return cache.covered
      const live = this.deps.getMessages()
      const j = live.findIndex((m) => m.id === cache.firstKeptId)
      if (j >= 0) return positionalLedger(live, (_m, i) => i <= j)
      // The frontier may be a transient regroup id that no longer resolves.
      // Its embedded epoch is the best remaining position signal: cover the
      // transcript prefix ending at that instant. The guard refuses an instant
      // outside the transcript's own span — such a frontier cannot describe a
      // summary of these messages, and claiming coverage there is invention.
      const at = frontierEpochMs(cache.firstKeptId)
      if (at !== null && live.length > 0) {
        const firstAt = Date.parse(live[0].createdAt)
        const lastAt = Date.parse(live[live.length - 1].createdAt)
        if (Number.isFinite(firstAt) && Number.isFinite(lastAt) && at >= firstAt && at <= lastAt) {
          return positionalLedger(live, (m) => {
            const t = Date.parse(m.createdAt)
            return Number.isFinite(t) && t <= at
          })
        }
      }
      // Unresolvable frontier: claim nothing. One re-summary costs an LLM call
      // but never stamps covered what no text describes — the ledger's first
      // rule, and strictly safer than the over-claim a blind prefix would make.
      return new Set<string>()
    }

    // Refill breaker active: reuse whatever summary state exists WITHOUT
    // absorbing the uncovered slice (the ledger must not claim what no LLM
    // saw — same discipline as a failed extension) and without firing a call.
    // No cache yet → plain truncation until the rhythm normalizes; the first
    // post-lift pass builds the full summary in one call. A caller that passes
    // `bypassBreaker` (the retired `context_compact` tool did, D6) skips this:
    // the call is an explicit paid decision, and the once-per-turn cap already
    // bounds its churn.
    if (this.deps.isSummarySuspended?.() && !opts?.bypassBreaker) {
      return withCompensation(cache ? cache.text : null, cacheCovered())
    }

    // D12 source tiering, evaluation order matters: `overflow` short-circuits
    // BEFORE any gate (the call is skipped, not merely barred), the other two
    // ranks only decide whether the narrative bar applies to a call that was
    // going to happen anyway.
    const summarySource = opts?.source ?? 'passive'
    if (summarySource === 'overflow') {
      return withCompensation(cache ? cache.text : null, cacheCovered())
    }
    // `manual` = the user asked for a cut; `tool` + an instruction = the model
    // asked with a focus of its own. Both are paid decisions, so a thin
    // narrative does not argue with them. Passive cuts must clear the bar.
    const bypassNarrativeGate = summarySource === 'manual' || (summarySource === 'tool' && Boolean(instruction?.trim()))
    // 批量门按落点缩放：8K 是 200K 窗口的刻度，小窗口上整个副本都不到 8K，
    // 固定常数会让摘要永远不落地（最需要补偿的小窗口最先失去它）。取落点的
    // 10%，钳在 [2K, SUMMARY_BATCH_TOKENS]；无落点的旧调用（legacy inject 入口）
    // 不做体积门，保持旧行为。
    const batchBar = ((): number => {
      const target = opts?.targetTokens
      if (typeof target !== 'number' || !(target > 0)) return 0
      return Math.min(SUMMARY_BATCH_TOKENS, Math.max(2_000, Math.round(target * 0.1)))
    })()
    const worthSummarizing = (slice: AgentMessage[]): boolean =>
      bypassNarrativeGate ||
      (narrativeCharsOf(slice) >= SUMMARY_NARRATIVE_MIN_CHARS &&
        estimateMessagesTokens(slice) >= batchBar)

    // No cache → summarize the full dropped region. A failed/empty summarizer
    // no longer voids the whole landing when the model handed over notes (D5):
    // the notes-only text lands with an EMPTY coverage claim (nothing may be
    // stamped covered — no LLM saw the region), and `firstKeptId: ''` keeps
    // the frontier unpinned (the falsy guard in seedHistorySummary drops the
    // cache at persistence, so a rehydrate re-summarizes honestly).
    if (!cache) {
      const built = buildDroppedRegionText(region)
      if (!built.text.trim() && !notesSection) return withCompensation(null)
      // D12 narrative bar: a thin region (a couple of prose paragraphs amid
      // 30 tool cycles) is not worth a call. Nothing lands, nothing is stamped
      // covered, and the region keeps accruing across cuts until it clears the
      // bar — the self-healing arm.
      if (!worthSummarizing(region)) {
        if (!notesSection) return withCompensation(null)
        const text = await this.composeWithNotes(null, notesSection, instruction)
        if (!text) return withCompensation(null)
        this.lastNotesLanded = true
        this.historySummary = { firstKeptId: '', text, covered: new Set<string>() }
        return withCompensation(text, new Set<string>())
      }
      const summarized = built.text.trim()
        ? await this.summarizeRegion(region, instruction)
        : null
      const summary = summarized?.text ?? null
      const text = await this.composeWithNotes(summary, notesSection, instruction)
      if (!text) {
        console.warn('[AgentEngine] history summary empty, using plain truncation')
        return withCompensation(null)
      }
      if (notesSection) this.lastNotesLanded = true
      const covered = new Set(summarized?.coveredIds ?? [])
      this.historySummary = {
        firstKeptId: summary ? frontierId : '',
        text,
        // Only what the summarizer really saw is covered — the 40K-capped
        // tail stays uncovered so the next pass absorbs it (review_20260929 中3).
        covered,
      }
      console.log(`[AgentEngine] injected history summary (${text.length} chars) for ${dropped.length} dropped messages`)
      return withCompensation(text, covered)
    }

    // Unified cache rule: uncovered = currently-dropped − already-covered.
    // Positions cannot tell them apart — protection releases (the last text
    // user message ceding to a newer turn, the hot zone sliding) drop messages
    // BEHIND the frontier, and those must be absorbed like any other new drop.
    const covered = cache.covered ?? cacheCovered() ?? new Set<string>()
    const uncovered = region.filter((m) => !covered.has(m.id))
    if (uncovered.length === 0) {
      // Everything currently dropped is already covered — the cached text rides
      // as-is. The one exception: a tool call's notes still land (D5 — the model
      // paid for this pass), joined onto the cached text without moving the
      // frontier or the coverage ledger.
      if (!notesSection) return withCompensation(cache.text, covered)
      const text = await this.composeWithNotes(cache.text, notesSection, instruction)
      if (!text) return withCompensation(cache.text, covered)
      this.lastNotesLanded = true
      this.historySummary = { ...cache, text }
      return withCompensation(text, covered)
    }

    // Below the accrual line the cached text is reused WITHOUT absorbing, so
    // the uncovered slice keeps accruing and one LLM call covers it all: a
    // light drop lands new content on essentially every cut of a long tool
    // loop, and a summary call per cut is exactly the cost this cache exists
    // to avoid. The bar is the D12 NARRATIVE one (assistant prose chars), not
    // the retired 12K volume line: volume is what tool pipelines generate
    // cheaply, prose is what only a summary can preserve. The uncovered hole
    // is bounded by the bar (the replays carry the recent user intent across
    // it). A tool call's notes land regardless — they are not coverage, only
    // the merged text is.
    const built = buildDroppedRegionText(uncovered)
    const wantsExtension = built.text.trim().length > 0 && worthSummarizing(uncovered)
    if (!wantsExtension && !notesSection) return withCompensation(cache.text, covered)
    const extraResult = wantsExtension ? await this.summarizeRegion(uncovered, instruction) : null
    const extra = extraResult?.text ?? null
    if (!extra && !notesSection) return withCompensation(cache.text, covered)
    const parts = [cache.text]
    if (extra) parts.push(extra)
    if (notesSection) parts.push(notesSection)
    const text = await this.cappedSummaryText(parts.join('\n\n'), instruction)
    if (!text) {
      // Roll failed: the OLD text and OLD coverage stay landed — the new slice
      // is not stamped covered (the ledger may only claim what the text really
      // carries), so it retries on a later pass, exactly like a failed extension.
      return withCompensation(cache.text, covered)
    }
    if (notesSection) this.lastNotesLanded = true
    const landed = new Set([...covered, ...(extraResult?.coveredIds ?? [])])
    this.historySummary = {
      // The frontier only advances when an extension REALLY ran: a notes-only
      // landing must not pin the frontier onto slices no summary text covers.
      firstKeptId: extra ? frontierId : cache.firstKeptId,
      text,
      // Same rule as the first pass: only the built prefix enters the ledger,
      // so a slice capped away by SUMMARY_INPUT_CAP is retried next pass
      // instead of being stamped covered and lost forever. On the roll path
      // the roll saw the whole merged text, so absorbing everything is honest.
      covered: landed,
    }
    console.log(`[AgentEngine] extended history summary (${text.length} chars) for ${uncovered.length} newly-dropped messages`)
    return withCompensation(text, landed)
  }

  estimateTokens(messages?: AgentMessage[]): number {
    // CJK-aware shared estimator (engine/context-estimate.ts). The old flat
    // chars/3.5 undercounted Chinese text ~3x, which delayed every compaction
    // trigger past the point where the provider rejects the request.
    return estimateMessagesTokens(messages ?? this.deps.getMessages())
  }

  /**
   * Step 2 of a cut: archive old tool_results toward `targetTokens`
   * (calibrated copy units). No gate of its own — the epoch predicate already
   * decided the head is moving, so this step takes as much as the directed
   * walk allows and hands the result back. The placeholders live in the FROZEN
   * base, so there is no ledger to carry them across requests: planNanoArchival
   * skips blocks that already carry a placeholder, which makes every id it
   * returns genuinely fresh by construction (`gateArchivedIds` retired with
   * the re-derive-every-request pipeline it existed to stabilize).
   *
   * Units: the planner walks in char heuristics, the target speaks calibrated
   * wire. `scale` converts one into the other, and `overhead` is the fixed
   * part the heuristic never sees — scale 1 with zero overhead reduces to the
   * additive form byte for byte.
   */
  nanoCompact(messages: AgentMessage[], targetTokens: number, fixedOverhead = 0): AgentMessage[] {
    const price = this.copyTokens(messages, fixedOverhead)
    const totalH = this.estimateTokens(messages)
    const overhead = Math.max(0, price - totalH)
    const scale = totalH > 0 && price < totalH ? price / totalH : 1
    // The planner's budget is `usedTokens − targetTokens`, so both sides go
    // into heuristic units; the mandate share is subtracted inside it (a cut
    // must not spend the same budget twice).
    const targetH = Math.max(0, (targetTokens - overhead) / scale)
    const plan = planNanoArchival(messages, {
      mandatedIds: this.mandatedCompressIds,
      usedTokens: totalH,
      targetTokens: targetH,
      // The hot zone scales off the WIRE target the caller gave (floor), not
      // the heuristic remainder targetH — targetH already had the fixed
      // overhead subtracted and would shrink the hot zone by that ratio.
      hotBudgetTokens: hotToolResultTokens(targetTokens),
    })
    // Written on EVERY path (the early return below included): a stale record
    // would report the previous cut's depth as this one's.
    this.lastNanoArchive = {
      used: price,
      archived: plan.ids.size,
      reclaimed: Math.round(plan.reclaimedTokens * scale),
      target: Math.round(targetTokens),
    }
    if (plan.ids.size === 0) return messages

    // The placeholder bytes are stable for the life of the base: the
    // tool_result_id is minted once onto the SOURCE block (the one property
    // this pass still writes through, so the id survives the DB roundtrip and
    // the rehydrated base mints the same glyph), and the placeholder text
    // itself is baked into the frozen epoch — no request below the next cut
    // re-derives it, which is the structural replacement for the retired
    // "re-derive, never remember" ledger dance.
    return messages.map((msg) => {
      if (msg.role !== 'user') return msg
      let modified = false
      const newBlocks = msg.contentBlocks.map((block) => {
        if (block.type !== 'tool_result') return block
        const tr = block as ToolResultBlock
        if (!plan.ids.has(tr.tool_use_id)) return block
        if (!tr.tool_result_id) tr.tool_result_id = crypto.randomUUID()
        modified = true
        return { ...tr, content: `⟨archived: ${tr.tool_result_id}⟩` }
      })
      return modified ? { ...msg, contentBlocks: newBlocks } : msg
    })
  }

  /** PLAN-0.5.3 二：切割步——过期图片降级为文本。保鲜窗按**真实用户
   *  回合**计（isRealUserTurn；tool_result 回执虽是 user 角色但不算回合），
   *  KEEP 是保底：图片在自身回合 + 之后 KEEP 个用户回合内原样上线，从第
   *  KEEP+1 个后续回合起才换成文本。有宿主 OCR 时文本 = `imageArchiveTextOf`
   *  的「指针 + OCR 正文」（2026-11-29 修订：像素走了，读图能力以文字形式
   *  留着，模型不必为已经看过的图再跑一趟工具）；取不到就只是路径指针（见
   *  imagePlaceholderOf）。tool_result 的截图侧信道（imageData）同窗剥离并
   *  在正文尾注明——它没有盘上路径，无处 OCR。
   *
   *  只在 directCut 里跑：转换会改 base 字节，而切割本来就在付这次 head
   *  move——按请求重推导（wedge 形态）会让冻结 base 的前缀缓存逐请求失效，
   *  正是 epoch 设计要避免的形状。OCR 也只在这一刻跑一次，结果随冻结 base
   *  固定下来；同一切内字节稳定。 */
  async archiveStaleImages(messages: AgentMessage[]): Promise<AgentMessage[]> {
    const userIdx: number[] = []
    messages.forEach((m, i) => {
      if (isRealUserTurn(m)) userIdx.push(i)
    })
    // `- 1` 就是保底的一轮：keepFrom 落在图片回合之后第 KEEP 个回合，而不是
    // 倒数第 KEEP 个回合——后者会让图片在「自身 + 1 个后续回合」后就被归档，
    // 与 KEEP=2（讨论还在进行时图必须可见）的字面承诺差一轮。
    if (userIdx.length <= IMAGE_ARCHIVE_KEEP_USER_TURNS) return messages
    const keepFrom = userIdx[userIdx.length - IMAGE_ARCHIVE_KEEP_USER_TURNS - 1]

    // OCR 前置：先把窗外图片路径去重收齐，一张图只跑一次（同一路径可能在
    // 多条消息里出现，例如重发）。数量/字数/时限三道帽见上方常量——切割卡在
    // 请求路径上，不能为陈年截图付出无界时间。
    const stalePaths: string[] = []
    for (let i = 0; i < keepFrom; i++) {
      for (const b of messages[i].contentBlocks) {
        if (b.type === 'image' && !stalePaths.includes(b.path)) stalePaths.push(b.path)
      }
    }
    const ocrByPath = new Map<string, string | null>()
    const reader = this.deps.imageOcrText
    if (reader) {
      const deadline = Date.now() + IMAGE_ARCHIVE_OCR_TOTAL_MS
      for (const path of stalePaths.slice(0, IMAGE_ARCHIVE_OCR_MAX_FILES)) {
        const left = deadline - Date.now()
        if (left <= 0) break
        try {
          ocrByPath.set(path, (await raceTimeout(reader(path), left)) ?? null)
        } catch {
          // 未装模型 / 文件没了 / 超时：都只回落路径指针，归档照做。
          ocrByPath.set(path, null)
        }
      }
    }

    let changed = false
    const out = messages.map((m, i) => {
      if (i >= keepFrom) return m
      const hasImage = m.contentBlocks.some((b) => b.type === 'image' || (b.type === 'tool_result' && !!(b as ToolResultBlock).imageData))
      if (!hasImage) return m
      const blocks = m.contentBlocks.map((b) => {
        if (b.type === 'image') {
          changed = true
          return { type: 'text' as const, text: imageArchiveTextOf(b.path, ocrByPath.get(b.path) ?? null) }
        }
        if (b.type === 'tool_result' && (b as ToolResultBlock).imageData) {
          changed = true
          const tr = b as ToolResultBlock
          const note = tr.content ? '\n[screenshot archived]' : '[screenshot archived]'
          return { ...tr, imageData: undefined, content: `${tr.content}${note}` }
        }
        return b
      })
      return { ...m, contentBlocks: blocks }
    })
    return changed ? out : messages
  }

  /** Strip thinking off assistant messages behind the turn anchor. Step 3 of a
   *  cut and deliberately UNCONDITIONAL there: the retired usage gate existed
   *  to decide whether a per-request pass was worth a head move, and it needed
   *  a latch because a non-latched gate oscillated (strip shrank the reading
   *  below the line, thinking re-entered, the gate reopened). A cut moves the
   *  head exactly once by definition, so there is nothing to oscillate and no
   *  gate to hold — the strip just runs.
   *
   *  Two bookkeeping corrections ride along, both in heuristic units:
   *  `outputTokens` is cleared on a stripped message (that report priced the
   *  thinking now gone — estimateMessagesTokens would otherwise keep billing
   *  the message at the report alone, the 模块11 underprice rule inverted),
   *  and the report anchor's `inputTokens` loses the weight of every block
   *  stripped BEFORE it (its prompt held them; left alone the anchor over-reads
   *  by exactly that weight on the turn's first request). The CJK-heavy
   *  heuristic over-prices DeepSeek's thinking by ~30%, so the corrected anchor
   *  UNDER-reads for that one request until the next real report — the safer
   *  error, and the backstop readers absorb it. Untouched messages keep their
   *  identity. */
  stripStaleThinking(messages: AgentMessage[]): AgentMessage[] {
    const anchor = lastTextUserMessageIndex(messages)
    if (anchor < 0) return messages

    let reportIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].inputTokens) {
        reportIdx = i
        break
      }
    }

    let strippedBeforeReport = 0
    let changed = false
    const out = messages.map((m, i) => {
      if (i >= anchor || m.role !== 'assistant' || !m.contentBlocks.some(isThinkingBlock)) return m
      changed = true
      if (i < reportIdx) {
        for (const b of m.contentBlocks) {
          if (isThinkingBlock(b)) strippedBeforeReport += estimateTextTokens(thinkingTextOf(b))
        }
      }
      return { ...m, contentBlocks: m.contentBlocks.filter((b) => !isThinkingBlock(b)), outputTokens: undefined }
    })
    if (!changed) return messages
    if (reportIdx >= 0 && strippedBeforeReport > 0) {
      const r = out[reportIdx]
      out[reportIdx] = { ...r, inputTokens: Math.max(1, (r.inputTokens ?? 0) - strippedBeforeReport) }
    }
    return out
  }

  /** Heuristic token contribution of ONE message — the same rule
   *  estimateMessagesTokens applies, scoped to a single message so the drop
   *  walk can subtract a cycle's weight without re-walking the whole list. */
  private contributionOf(msg: AgentMessage): number {
    return estimateMessagesTokens([msg])
  }

  /** Text-only contribution of ONE message — what a stripped user message
   *  (tool_results removed, text kept) still weighs after the strip. Deliberately
   *  NOT estimateMessagesTokens: that returns a real outputTokens report whole,
   *  which would zero the strip's delta. */
  private textContributionOf(msg: AgentMessage): number {
    let total = 0
    for (const b of msg.contentBlocks) {
      if (b.type === 'text') total += estimateTextTokens(b.text)
    }
    return total
  }

  /** The skeleton band's heat budget (PLAN-compaction-bands M2/M3): newest
   *  non-placeholder tool_result blocks until `hotToolResultTokens(target)`.
   *  Tool_use argument archival reads the SAME budget but walks the ARGUMENTS
   *  (see archiveToolUseArgs — a result-side budget is blind to the
   *  small-result/big-argument shape, where every `ok` result looks hot while
   *  the payloads carry the weight).
   *
   *  Placeholders are skipped: their body is already gone (45 tokens), so they
   *  neither consume the heat budget nor deserve protection — otherwise a run
   *  of cheap placeholders would extend the hot zone over the whole band and
   *  freeze the steps behind nano. The newest FULL result is always protected
   *  (the first block enters regardless of size). */
  private protectedToolResultIds(messages: AgentMessage[], targetTokens: number): Set<string> {
    const hotBudget = hotToolResultTokens(targetTokens)
    const hotIds = new Set<string>()
    let hotSpent = 0
    let sawAny = false
    outer: for (let i = messages.length - 1; i >= 0; i--) {
      const blocks = messages[i].contentBlocks
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j]
        if (block.type !== 'tool_result') continue
        const content = block.content || ''
        if (TOOL_RESULT_PLACEHOLDER_PREFIXES.some((p) => content.startsWith(p))) continue
        const blockPrice = nanoBlockPrice(block)
        if (sawAny && hotSpent + blockPrice > hotBudget) break outer
        hotIds.add(block.tool_use_id)
        hotSpent += blockPrice
        sawAny = true
      }
    }
    return hotIds
  }

  /** Step 4 of a cut: TOOL_USE ARGUMENT ARCHIVAL (PLAN-compaction-bands 4.4 /
   *  M4). Oversized write/edit payloads — the argument ECHO of a call that
   *  already executed — become a path + size + read pointer. The result block
   *  is untouched, the tool_use id is untouched, and the message shape is
   *  untouched: the request stays wire-valid and pairing stays intact.
   *
   *  Protection is the argument-side hot zone: newest tool_use blocks until the
   *  same token budget the result hot zone uses, measured on the ARGUMENTS
   *  (`protectedToolResultIds` budgets result bodies, which is blind to a
   *  small-result/big-argument session — `ok` costs ~2 tokens, so every call
   *  would look hot while the weight sits in the payloads). Budgeting the
   *  arguments gives the right shape in both directions: big payloads protect
   *  only the newest few, cheap payloads are not worth archiving anyway. Also
   *  protected: calls whose result FAILED (the file may not exist on disk, so
   *  the argument is the retry material) and calls with no result at all (not
   *  yet executed). Everything else, oldest-first, while the calibrated price
   *  stays above the step target. */
  archiveToolUseArgs(messages: AgentMessage[], targetTokens: number, fixedOverhead = 0): AgentMessage[] {
    const price = this.copyTokens(messages, fixedOverhead)
    if (price <= targetTokens) return messages

    const blockPrice = (tu: ToolUseBlock): number =>
      estimateTextTokens(JSON.stringify(tu.input ?? {}) + tu.name)
    const hotBudget = hotToolResultTokens(targetTokens)
    const hotIds = new Set<string>()
    let hotSpent = 0
    let sawAny = false
    outer: for (let i = messages.length - 1; i >= 0; i--) {
      const blocks = messages[i].contentBlocks
      for (let j = blocks.length - 1; j >= 0; j--) {
        const block = blocks[j]
        if (block.type !== 'tool_use') continue
        const tu = block as ToolUseBlock
        const p = blockPrice(tu)
        if (sawAny && hotSpent + p > hotBudget) break outer
        hotIds.add(tu.id)
        hotSpent += p
        sawAny = true
      }
    }

    const resultIds = new Set<string>()
    const failedIds = new Set<string>()
    for (const msg of messages) {
      if (msg.role !== 'user') continue
      for (const block of msg.contentBlocks) {
        if (block.type !== 'tool_result') continue
        const tr = block as ToolResultBlock
        resultIds.add(tr.tool_use_id)
        if (tr.is_error === true) failedIds.add(tr.tool_use_id)
      }
    }

    let running = price
    const replacements = new Map<number, AgentMessage>()
    for (let i = 0; i < messages.length && running > targetTokens; i++) {
      const msg = messages[i]
      if (msg.role !== 'assistant') continue
      let blocks: ContentBlock[] | null = null
      for (let j = 0; j < msg.contentBlocks.length; j++) {
        if (running <= targetTokens) break
        const block = msg.contentBlocks[j]
        if (block.type !== 'tool_use') continue
        const tu = block as ToolUseBlock
        if (hotIds.has(tu.id)) continue
        if (!resultIds.has(tu.id) || failedIds.has(tu.id)) continue
        const archived = archivedToolUseInput(tu)
        if (!archived) continue
        const nextBlock: ToolUseBlock = { ...tu, input: archived }
        const delta = blockPrice(tu) - blockPrice(nextBlock)
        if (delta <= 0) continue
        blocks = blocks ?? msg.contentBlocks.slice()
        blocks[j] = nextBlock
        running -= delta
      }
      if (blocks) replacements.set(i, { ...msg, contentBlocks: blocks })
    }

    if (replacements.size === 0) return messages
    const out = messages.map((m, i) => replacements.get(i) ?? m)
    console.log(
      `[AgentEngine] archiveToolUseArgs: archived ${replacements.size} message(s) ` +
        `(copy ${price} → ~${Math.round(running)}, target ${Math.round(targetTokens)})`,
    )
    return out
  }

  /** Step 4 of a cut: the SKELETON BAND (PLAN-compaction-bands D7 / 4.5).
   *
   *  A continuous old-age band: every tool cycle in it loses its tool half, but
   *  ALL non-tool text survives — an assistant message's prose becomes a
   *  text-only shell, a user message's typed words stay while its tool_results
   *  go. Nothing is truncated, so the skeleton reads as the narrative of the
   *  work; the dropped actions are recoverable through the dropped-tool pointer
   *  lines + summary.
   *
   *  Protection is two shared facts, not local constants:
   *   · the SAME token hot zone nano uses (`hotToolResultTokens(target)`, walked
   *     over the newest tool_result blocks) — one heat budget for the whole
   *     ladder;
   *   · the current ask: the last text-bearing user message and everything from
   *     it onward.
   *  The retired 3-round / 8K protections were count-based proxies for exactly
   *  these two.
   *
   *  `exec` failure promotion: a cycle whose exec result is `is_error` is
   *  reasoning material, not a dead log — it stays whole in the placeholder
   *  band (nano may already have pointered its body). This is what makes "the
   *  failure trail survives longer than successes" true at the light layer too.
   *
   *  The walk is oldest-first and stops the moment the calibrated price reaches
   *  the target, or when the band has no eligible cycle left — whichever comes
   *  first. No reclaim floor, no revert. */
  lightCompact(messages: AgentMessage[], targetTokens: number, fixedOverhead = 0): AgentMessage[] {
    const price = this.copyTokens(messages, fixedOverhead)
    if (price <= targetTokens) return messages

    const contributions = messages.map((m) => this.contributionOf(m))
    const totalH = contributions.reduce((a, b) => a + b, 0)
    const overhead = Math.max(0, price - totalH)
    const scale = totalH > 0 && price < totalH ? price / totalH : 1

    let droppedH = 0
    const fits = (): boolean => (totalH - droppedH) * scale + overhead <= targetTokens

    // Shared hot zone: the same token budget nano uses (one reading for the
    // whole ladder, see protectedToolResultIds). The retention TABLE is
    // deliberately not applied here — light's band is allowed to eat retained
    // results; pointers are the recovery path. Placeholders are skipped so
    // cheap pointers cannot freeze the band; the newest full result always
    // survives.
    const hotIds = this.protectedToolResultIds(messages, targetTokens)

    // The current ask: the last user message that carries typed text. It and
    // everything after it are protected — the skeleton band only reaches older.
    let lastTextUser = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]
      if (m.role === 'user' && m.contentBlocks.some((b) => b.type === 'text')) {
        lastTextUser = i
        break
      }
    }

    const toolNameOf = new Map<string, string>()
    for (const msg of messages) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'tool_use') toolNameOf.set(block.id, block.name)
      }
    }

    // The skeleton keeps non-tool TEXT only. An assistant shell must not leave
    // an orphan tool_use; a user shell must not leave an orphan tool_result.
    const textOnly = (msg: AgentMessage): ContentBlock[] => msg.contentBlocks.filter((b) => b.type === 'text')

    const toDelete = new Set<number>()
    const replacements = new Map<number, AgentMessage>()
    let roundsDropped = 0

    for (let i = 0; i < messages.length - 1; i++) {
      if (fits()) break // floor reached — the rest of the band stays
      if (toDelete.has(i) || replacements.has(i)) continue
      const current = messages[i]
      const next = messages[i + 1]
      if (current.role !== 'assistant' || next.role !== 'user') continue
      // The pair that CONTAINS the current ask is never skeleton material.
      // (Later cycles are protected by the hot zone, not by age.)
      if (lastTextUser >= 0 && (i === lastTextUser || i + 1 === lastTextUser)) continue

      const uses = current.contentBlocks.filter((b): b is ToolUseBlock => b.type === 'tool_use')
      const results = next.contentBlocks.filter((b): b is ToolResultBlock => b.type === 'tool_result')
      if (!uses.length || !results.length) continue
      const useIds = new Set(uses.map((b) => b.id))
      const matching = results.filter((r) => useIds.has(r.tool_use_id))
      if (!matching.length) continue

      // Shared hot zone: a cycle touching it stays whole.
      if (matching.some((r) => hotIds.has(r.tool_use_id))) continue

      // Failure promotion: failed exec output is the reasoning trail.
      const failedExec = matching.some(
        (r) => r.is_error === true && toolNameOf.get(r.tool_use_id) === 'exec',
      )
      if (failedExec) continue

      const keptAssistantText = textOnly(current)
      if (keptAssistantText.length) {
        replacements.set(i, { ...current, contentBlocks: keptAssistantText })
        this.lastSkeletonIds.add(current.id)
      } else {
        toDelete.add(i)
      }

      const keptUserText = textOnly(next)
      if (keptUserText.length) {
        replacements.set(i + 1, { ...next, contentBlocks: keptUserText })
        this.lastSkeletonIds.add(next.id)
      } else {
        toDelete.add(i + 1)
      }

      const beforeH = contributions[i] + contributions[i + 1]
      const afterH =
        (keptAssistantText.length ? this.textContributionOf(current) : 0) +
        (keptUserText.length ? this.textContributionOf(next) : 0)
      droppedH += Math.max(0, beforeH - afterH)
      roundsDropped++
    }

    if (roundsDropped === 0) return messages

    const newMessages: AgentMessage[] = []
    for (let i = 0; i < messages.length; i++) {
      if (toDelete.has(i)) continue
      newMessages.push(replacements.get(i) ?? messages[i])
    }

    console.log(
      `[AgentEngine] lightCompact: dropped ${roundsDropped} tool cycles ` +
        `(copy ${price} → ${Math.round((totalH - droppedH) * scale + overhead)}, target ${Math.round(targetTokens)})`,
    )
    return newMessages
  }

  /** Upper bound on what the compensation block's replay arm can spend: the
   *  user-role TEXT in the copy (the only thing collectUserReplays replays),
   *  capped by its budget. An upper bound over-reserves when a cut drops only
   *  part of that text — the safe direction: the copy lands lower, never
   *  higher. */
  private replayReserveTokens(messages: AgentMessage[]): number {
    let total = 0
    for (const msg of messages) {
      if (msg.role !== 'user') continue
      for (const block of msg.contentBlocks) {
        if (block.type === 'text') total += estimateTextTokens(block.text)
      }
    }
    return Math.min(USER_REPLAY_BUDGET_TOKENS, total)
  }

  /** The pinned task contract text (PLAN-compaction-bands 4.9): the first
   *  text-bearing user message in the LIVE transcript, capped at
   *  TASK_CONTRACT_MAX_CHARS. Synthetic messages are skipped — the live list
   *  never carries them, but a hosted client could hand one over. */
  private taskContractText(): string | null {
    const live = this.deps.getMessages()
    for (const m of live) {
      if (m.role !== 'user' || isSyntheticMessage(m)) continue
      for (const block of m.contentBlocks) {
        if (block.type !== 'text') continue
        const text = block.text.trim()
        if (!text) continue
        return text.length <= TASK_CONTRACT_MAX_CHARS
          ? text
          : text.slice(0, TASK_CONTRACT_MAX_CHARS) + '…'
      }
    }
    return null
  }

  /** D15: prepare the bounded file backfill for one cut. Candidates are the
   *  copy's newest successful write/edit paths; each file is read from disk
   *  (host-injected reader) and fitted into the shared budget, newest first.
   *  Returns [] when the host cannot read files or the landing has no budget.
   *  Coverage against the kept tail is NOT checked here — the ladder has not
   *  run yet, and the whole point is to restore files the ladder is about to
   *  archive; directCut filters the prepared entries after the steps settle. */
  private async prepareFileBackfill(
    copy: AgentMessage[],
    targetTokens: number,
  ): Promise<FileBackfillEntry[]> {
    const reader = this.deps.readWorkspaceFile
    const budget = fileBackfillTokens(targetTokens)
    if (!reader || budget <= 0) return []
    const entries: FileBackfillEntry[] = []
    let remaining = Math.max(0, budget - FILE_BACKFILL_HEADER_RESERVE_TOKENS)
    for (const path of backfillCandidates(copy)) {
      if (remaining <= 0) break
      let content: string | null = null
      try {
        content = await raceTimeout(reader(path), FILE_BACKFILL_READ_TIMEOUT_MS)
      } catch {
        // Deleted / unreadable / outside the workspace: skip the file, the
        // cut itself is unaffected.
        content = null
      }
      if (typeof content !== 'string' || !content.trim()) continue
      const fitted = fitBackfillText(content, remaining)
      if (!fitted) continue
      entries.push({ path, text: fitted.text, tokens: fitted.tokens })
      remaining -= fitted.tokens
    }
    return entries
  }

  /** Post-ladder half of D15: keep only entries the surviving tail does not
   *  already show verbatim. A write whose argument echo stayed readable needs
   *  no second copy; one archived by tool_args (or dropped with its cycle)
   *  does. */
  private filterFileBackfill(entries: FileBackfillEntry[], kept: AgentMessage[]): FileBackfillEntry[] {
    if (entries.length === 0) return entries
    return entries.filter((entry) => !fileCoveredInMessages(kept, entry.text))
  }

  /** D14 observation: the landed copy split into the four bands (plus the
   *  compensation block). Heuristic units — the log line's job is to show WHERE
   *  the window went, not to re-price the request. */
  private bandStats(messages: AgentMessage[]): CompactionBands {
    const bands: CompactionBands = { summary: 0, compensation: 0, skeleton: 0, placeholder: 0, verbatim: 0 }
    for (const msg of messages) {
      const price = this.contributionOf(msg)
      if (msg.id.startsWith('summary_')) {
        bands.summary += price
        continue
      }
      if (isSyntheticMessage(msg) || this.lastReplayIds.has(msg.id)) {
        bands.compensation += price
        continue
      }
      const archived = msg.contentBlocks.some((block) => {
        if (block.type === 'tool_result') {
          return TOOL_RESULT_PLACEHOLDER_PREFIXES.some((p) => (block.content || '').startsWith(p))
        }
        if (block.type === 'tool_use') return JSON.stringify(block.input ?? {}).includes('⟨archived:')
        return false
      })
      if (archived) {
        bands.placeholder += price
        continue
      }
      if (this.lastSkeletonIds.has(msg.id)) {
        bands.skeleton += price
        continue
      }
      bands.verbatim += price
    }
    return bands
  }

  /** Materialize one directed cut on the current COPY (PLAN-compaction-bands
   *  M1, replacing the two-tier fit-line cut).
   *
   *  The caller hands TWO lines:
   *    · `triggerTokens` — T, the predicate's line. The early-out answers it:
   *      a copy at or below T has no work to do.
   *    · `targetTokens` — the floor, the ONE landing promise.
   *
   *  The demotion ladder runs on EVERY cut, in this order (D2: cheapest head
   *  bytes first), each step only while the copy still prices above the step
   *  target:
   *      1. stale reasoning     — thinking blocks before the turn anchor
   *      2. nano archive        — old tool_results → placeholders
   *      3. stale images        — outside the keep window → OCR text/pointers
   *      4. tool_use args       — big write/edit payloads → path+size pointers
   *      5. light drop          — whole tool cycles, oldest first
   *      6. hard truncate       — oldest prefix (skipped when allowHard is false)
   *      7. one summary + compensation block, baked into the new base
   *
   *  Thinking runs FIRST: it is the cheapest head-tier byte, and running it on
   *  every cut keeps the ladder from opening with an expensive step.
   *
   *  The summary's replay block is prepended AFTER the steps, so its weight is
   *  reserved out of the step target (`replayReserveTokens`) — otherwise a 10K
   *  verbatim replay would undo the floor landing. The summary text itself
   *  rides ON TOP of the promise: it is the record of the dropped region, not a
   *  discretionary luxury, and it is bounded by HISTORY_SUMMARY_MAX_CHARS.
   *
   *  The epoch ALWAYS materializes: a cut that did not become the base would
   *  have to be re-derived next request, which is exactly the churn this design
   *  retires.
   *
   *  Cutting from the copy (never the transcript) is load-bearing: the new base
   *  is derived from the old one, so a region dropped two epochs ago cannot
   *  ride back in. */
  async directCut(
    targetTokens: number,
    opts: {
      instruction?: string
      notes?: string
      /** Light-depth only, no hard truncation (D8's two-power split; the
       *  retired `context_compact` tool set this false). */
      allowHard?: boolean
      bypassBreaker?: boolean
      overhead?: number
      /** Priced instead of assembling a fresh copy (prewarm prices its own). */
      copy?: AgentMessage[]
      /** T, the trigger line (`fitLineOf`). Early-out answers it; absent ⇒ the
       *  target doubles as the trigger (manual / overflow cuts). */
      triggerTokens?: number
      /** Fed to the summary's D12 source tiering (see injectHistorySummaryInto). */
      source?: 'passive' | 'manual' | 'tool' | 'overflow'
    } = {},
  ): Promise<DirectCutResult> {
    const overhead = opts.overhead ?? this.lastRequestOverhead
    const copy = opts.copy ?? this.assembleCopy()
    const priceBefore = this.priceCopy(copy, overhead)
    const target = Math.max(0, Math.round(targetTokens))
    const trigger = opts.triggerTokens == null ? target : Math.max(0, Math.round(opts.triggerTokens))
    const strategies: string[] = []
    // D14 observation: per-cut identity ledgers (light shells / replay ids).
    this.lastSkeletonIds = new Set()
    this.lastReplayIds = new Set()
    // The early-out answers the TRIGGER: a copy at/below T has no work to do.
    if (priceBefore <= trigger) {
      return {
        messages: copy,
        strategies,
        cut: false,
        deep: false,
        priceBefore,
        priceAfter: priceBefore,
        targetTokens: target,
        droppedMessages: 0,
        tokensPostCut: priceBefore,
        willRetriggerNextTurn: false,
        keptMessages: copy.length,
        summarizedMessages: 0,
        bands: this.bandStats(copy),
      }
    }

    // The compensation block is prepended after the ladder, so its weight has
    // to come out of the steps' aim or the floor landing promise is fiction: a
    // 10K verbatim replay block on a 92K floor leaves the next cut one turn
    // away. Reserve what the dropped region can actually replay (user TEXT in
    // the copy, capped by the budget) PLUS the pinned task contract, which is
    // derived from the live transcript and rides every compensation block.
    const contractText = this.taskContractText()
    const contractReserve = contractText === null
      ? 0
      : this.contributionOf(makeTaskContractMessage(contractText))
    // D15 file backfill: prepared BEFORE the ladder so its weight is reserved
    // out of the step target (the landing promise must include every block the
    // compensation region prepends), then filtered after the ladder against the
    // tail that survived. `overflow` skips the arm: a provider-400 retry is no
    // moment to add disk reads.
    const preparedBackfill = opts.source === 'overflow'
      ? []
      : await this.prepareFileBackfill(copy, target)
    const backfillReserve = preparedBackfill.length === 0
      ? 0
      : preparedBackfill.reduce((sum, entry) => sum + entry.tokens, 0) + FILE_BACKFILL_HEADER_RESERVE_TOKENS
    // The summary and the dropped-tool reminder are compensation too: they
    // ride the block this pass prepends, and the summary may grow by a fresh
    // region body (see SUMMARY_GROWTH_RESERVE_TOKENS). Reserving only replays
    // and the contract left the landing 5-6K above the floor on real replay.
    const summaryReserve = this.historySummary?.text
      ? this.contributionOf(makeHistorySummaryMessage(this.historySummary.text)) + SUMMARY_GROWTH_RESERVE_TOKENS
      : 0
    const carryReminder = reminderTextOf(copy)
    const reminderReserve = carryReminder === null
      ? 0
      : this.contributionOf(makeDroppedReadReminderMessage(carryReminder))
    const forensicReserveText = mergeForensicManifest(
      forensicManifestTextOf(copy),
      buildForensicManifest(copy, []),
    )
    const forensicReserve = forensicReserveText === null ? 0 : estimateTextTokens(forensicReserveText)
    const stepTarget = Math.max(
      0,
      target - this.replayReserveTokens(copy) - contractReserve - backfillReserve - summaryReserve - reminderReserve - forensicReserve - COMPENSATION_SLACK_TOKENS,
    )
    // The ladder re-derives the compensation block from the pre-cut copy, so
    // its working copy starts synthetic-free. A placeholder-only cut re-prepends
    // the SAME synthetic objects — byte-identical.
    let working = copy.filter((m) => !isSyntheticMessage(m))
    let deep = false

    // 1. Stale reasoning — unconditionally first: pure re-derivation material,
    //    cheapest bytes the ladder can take.
    if (this.copyTokens(working, overhead) > stepTarget) {
      const stripped = this.stripStaleThinking(working)
      if (stripped !== working) {
        strategies.push('thinking')
        deep = true
      }
      working = stripped
    }

    // 2. nano archive — old tool_results → retrieval pointers.
    if (this.copyTokens(working, overhead) > stepTarget) {
      const compacted = this.nanoCompact(working, stepTarget, overhead)
      if (compacted !== working) strategies.push('nano')
      working = compacted
    }

    // 3. Stale images — outside the keep window → OCR text/pointers. Sits after
    //    nano because both replace blocks in place and merge into the same head
    //    move; async only for OCR (a cut runs at most a few images).
    if (this.copyTokens(working, overhead) > stepTarget) {
      const archivedImages = await this.archiveStaleImages(working)
      if (archivedImages !== working) {
        strategies.push('images')
        working = archivedImages
      }
    }

    // 4. Tool_use argument archival — oversized write/edit payload echoes →
    //    path + size + read pointer (PLAN-compaction-bands 4.4). Sits before
    //    light: it is strictly cheaper per byte (the call stays legible and
    //    the file is recoverable) than dropping the whole cycle.
    if (this.copyTokens(working, overhead) > stepTarget) {
      const archivedArgs = this.archiveToolUseArgs(working, stepTarget, overhead)
      if (archivedArgs !== working) {
        strategies.push('tool_args')
        working = archivedArgs
      }
    }

    // 5. Light drop — whole tool cycles, oldest first.
    if (this.copyTokens(working, overhead) > stepTarget) {
      const light = this.lightCompact(working, stepTarget, overhead)
      if (light !== working) {
        strategies.push('light')
        deep = true
      }
      working = light
    }

    // 6. Hard truncate — the oldest prefix, only when the caller allows it.
    if (this.copyTokens(working, overhead) > stepTarget && opts.allowHard !== false) {
      const hard = this.hardTruncate(working, stepTarget, overhead)
      if (hard !== working) {
        strategies.push('hard')
        deep = true
      }
      working = hard
    }

    // 7. One summary per cut, covering everything this cut dropped (`copy` is
    // the pre-wedge input so the dropped set is exactly "what the base held and
    // the kept tail does not"). A cut that dropped no messages re-prepends the
    // SAME synthetics — byte-identical, one code path.
    const fileBackfill = this.filterFileBackfill(preparedBackfill, working)
    // D14 observation: the ladder-only price (before compensation is prepended)
    // and the transcript counts. Taken here — `working` is the exact ladder
    // output that the summary/compensation pass receives.
    const postCutTokens = this.copyTokens(working, overhead)
    const preLadderMessages = copy.filter((m) => !isSyntheticMessage(m)).length
    const summaryBefore = this.historySummary
    const injected = await this.injectHistorySummaryInto(copy, working, opts.instruction, opts.notes, {
      bypassBreaker: opts.bypassBreaker,
      carryReminder,
      targetTokens: target,
      overhead,
      source: opts.source,
      fileBackfill,
    })
    // The base about to be frozen is the ONLY moment todo elision is free: the
    // head is moving anyway, so retiring all but the newest pair re-bills
    // nothing (between cuts it would rewrite a cached prefix — see
    // structuralWedge). Applied before pricing/accrual/bake so the ledger,
    // the bands and the event all describe the bytes that actually ship.
    const final = elideTodoWritePairs(injected)
    // `summary` means the landed TEXT moved in this pass — a cache carried over
    // from an earlier cut is not a strategy this cut exercised (its presence
    // must not be read as "something happened", see the no-op gate below).
    if (this.historySummary !== summaryBefore) strategies.push('summary')
    if (this.lastReminderCount > 0) strategies.push('reminder')
    // Backfill is compensation, not a head move: it only counts as a strategy
    // once some step actually fired (otherwise the no-op gate below must win,
    // and a "cut" that only ADDS bytes would trip the refill breaker).
    if (fileBackfill.length > 0 && strategies.length > 0) strategies.push('backfill')

    // A cut that freed nothing is NOT a cut. Every step can no-op while the
    // price still sits above the trigger (a text-only copy with hard off, or
    // steps whose floors are all hit), and the compensation block re-prepends
    // the base's own synthetics — bytes and price unchanged. Reporting
    // `cut: true` there would trip the refill breaker on a head that never
    // moved, emit a compaction event that freed nothing, and freeze a base
    // identical to the copy it was derived from.
    if (strategies.length === 0) {
      return {
        messages: copy,
        strategies,
        cut: false,
        deep: false,
        priceBefore,
        priceAfter: priceBefore,
        targetTokens: target,
        droppedMessages: 0,
        tokensPostCut: priceBefore,
        willRetriggerNextTurn: false,
        keptMessages: copy.length,
        summarizedMessages: 0,
        bands: this.bandStats(copy),
      }
    }
    strategies.push('epoch')
    // The cut is real: re-seed the read ledger from every successful read the
    // pre-cut copy evidences, so summaries claiming "already read" never meet
    // an empty gate after a rehydrate/restart.
    const compactedReadPaths = collectCompactedReadPaths(copy, [])
    if (compactedReadPaths.length > 0) {
      await this.deps.reconcileReadLedger?.(compactedReadPaths)
    }

    // Read the live list AFTER the await: a message appended meanwhile puts
    // `epochStart` past it (it belongs to the tail, not the base), and the id
    // anchor is what catches a list that shifted under us.
    const live = this.deps.getMessages()
    this.epochBase = final
    this.epochStart = live.length
    this.epochAnchorId = live.length > 0 ? live[live.length - 1].id : null
    this.epochCutAt = ++this.epochCounter
    const priceAfter = this.copyTokens(final, overhead)
    // The drops are real now, so the unrepresented region accrues — the next
    // cut's summary region is this slice plus whatever the cached text does not
    // cover yet (D6). Committed only here: a cut that no-opped ships the
    // untruncated copy and must not accrue anything.
    this.commitDroppedAccrual(copy, final)
    const keptMessages = working.length
    const summarizedMessages = Math.max(0, preLadderMessages - keptMessages)
    const willRetriggerNextTurn = priceAfter > trigger
    const bands = this.bandStats(final)
    console.log(
      `[AgentEngine] directCut: ${strategies.join('+')} — copy ${priceBefore} → ${priceAfter} ` +
        `(trigger ${trigger}, floor ${target}, step ${Math.round(stepTarget)}, deep=${deep ? 'yes' : 'no'}, ` +
        `dropped ${copy.length - final.length} messages, kept ${keptMessages}, summarized ${summarizedMessages}, ` +
        `post ${Math.round(postCutTokens)}, retrigger=${willRetriggerNextTurn ? 'yes' : 'no'}, ` +
        `summaryUpdated=${strategies.includes('summary') ? 'yes' : 'no'}, ` +
        `bands={summary:${bands.summary},compensation:${bands.compensation},skeleton:${bands.skeleton},` +
        `placeholder:${bands.placeholder},verbatim:${bands.verbatim}})`,
    )
    return {
      messages: final,
      strategies,
      cut: true,
      deep,
      priceBefore,
      priceAfter,
      targetTokens: target,
      droppedMessages: copy.length - final.length,
      tokensPostCut: postCutTokens,
      willRetriggerNextTurn,
      keptMessages,
      summarizedMessages,
      bands,
    }
  }

  /**
   * Predictive base materialization (PLAN-compaction-fit-line M3; the floor
   * landing per PLAN-compaction-bands M1): run the SAME directed cut the next
   * request would run, at idle, so the request path ships an already-frozen
   * copy instead of paying for a summary mid-turn.
   *
   *   · post-turn — the passive cut: trigger T, land at the floor.
   *   · manual (/compact) — same floor landing, hard allowed: the user asked.
   *   · tool — same floor, hard OFF (no production caller since the
   *     `context_compact` tool was retired, 2026-12-06).
   *
   * The lines are the ENGINE's (D11: the compactor does not compute `ask` or
   * the trigger line — the caller passes `fitLineOf(y, maxTokens)` and may pass
   * `floorLineOf(y)`). Returns the event for the caller to emit, or null when
   * the copy already fits (nothing to cut).
   */
  async prewarm(options: {
    /** The TOTAL window `y` (the fit line's denominator). */
    contextLength: number
    source: 'post-turn' | 'manual' | 'tool'
    instruction?: string
    /** An explicit handover note (formerly the `context_compact` tool's),
     *  composed verbatim onto the summary text and into the base — see
     *  injectHistorySummaryInto. */
    notes?: string
    /** The trigger line T (`fitLineOf(y, maxTokens)`), computed by the engine.
     *  DirectCut's early-out answers it. */
    fitLine?: number
    /** The floor (`floorLineOf(y)`), the cut's landing promise. Absent ⇒ the
     *  compactor derives it from `contextLength` (pure y-only formula). */
    floorLine?: number
  }): Promise<CompactionEvent | null> {
    const { contextLength, source, instruction, notes, fitLine } = options
    if (!contextLength || this.prewarmInFlight) return null
    if (this.deps.getMessages().length <= MIN_KEEP) return null
    this.prewarmInFlight = true
    const run = this.prewarmBody(contextLength, source, instruction, notes, fitLine, options.floorLine).finally(() => {
      this.prewarmInFlight = false
      this.prewarmPromise = null
    })
    this.prewarmPromise = run
    return run
  }

  /** The in-flight prewarm's promise, if any. The request path waits it out
   *  (awaitPrewarm) instead of racing a second concurrent summary call —
   *  review0924 M2, restated for the epoch: the cut a prewarm materializes IS
   *  the base the next build should ship. */
  private prewarmPromise: Promise<CompactionEvent | null> | null = null

  /** Request-path gate: an in-flight prewarm is about to freeze a base, so the
   *  build must assemble AFTER it lands. Without this wait the build prices a
   *  copy that is already obsolete, cuts it a second time and pays two
   *  summarization calls for one head move. Idle is a no-op; a failed prewarm
   *  swallows its own error (the request path cuts on its own). */
  async awaitPrewarm(): Promise<void> {
    if (this.prewarmPromise) await this.prewarmPromise.catch(() => {})
  }

  private async prewarmBody(
    contextLength: number,
    source: 'post-turn' | 'manual' | 'tool',
    instruction?: string,
    notes?: string,
    fitLine?: number,
    floorLine?: number,
  ): Promise<CompactionEvent | null> {
    // One landing for every arm — the floor. A missing line degrades to the
    // pure y-only formula rather than cutting at 0 ("cut something sane" beats
    // "cut to nothing" when the caller cannot say where the lines are).
    const line = fitLine != null && Number.isFinite(fitLine) ? Math.max(0, Math.round(fitLine)) : floorLineOf(contextLength)
    const floor = floorLine != null && Number.isFinite(floorLine)
      ? Math.max(0, Math.round(floorLine))
      : floorLineOf(contextLength)
    // The floor can never sit above the trigger: on a tiny window T may fall
    // below floor, and cutting to a number above the trigger would loop.
    const target = Math.min(floor, line)
    // tokensBefore/tokensAfter are the COPY's own units (copyTokens), not the
    // wire anchor: after a cut the anchor prices the PRE-cut request, and the
    // ring's re-base on tokensAfter could never drop below the cut it is
    // announcing (conv_20261120152212).
    const overhead = this.lastRequestOverhead
    const copy = this.assembleCopy()
    const tokensBefore = this.priceFullCopy(copy, overhead)
    const result = await this.directCut(target, {
      instruction,
      notes,
      allowHard: source !== 'tool',
      bypassBreaker: source === 'tool',
      overhead,
      copy,
      // `post-turn` is the passive rhythm's name on this API; directCut speaks
      // the summary tiering's vocabulary (D12).
      source: source === 'post-turn' ? 'passive' : source,
      triggerTokens: line,
    })
    if (!result.cut) return null
    const summary = this.historySummary
    console.log(
      `[AgentEngine] prewarm (${source}): ${result.strategies.join('+')} deep=${result.deep ? 'yes' : 'no'} ` +
        `dropped ${result.droppedMessages}, replays ${this.lastInjectReplayCount}, ` +
        `tokens ~${tokensBefore} → ~${Math.round(result.priceAfter)}`,
    )
    return {
      ts: Date.now(),
      source,
      strategies: result.strategies,
      droppedMessages: result.droppedMessages,
      replayedUserMessages: this.lastInjectReplayCount,
      tokensBefore,
      tokensAfter: result.priceAfter,
      tokensPostCut: result.tokensPostCut,
      willRetriggerNextTurn: result.willRetriggerNextTurn,
      keptMessages: result.keptMessages,
      summarizedMessages: result.summarizedMessages,
      bands: result.bands,
      // Pick the wire fields explicitly — the cache carries the internal
      // covered-id Set, which must not ride the IPC event.
      summary: summary ? { firstKeptId: summary.firstKeptId, text: summary.text } : undefined,
    }
  }
}
