// ── Tool executor facade ──
// One ToolExecutor per engine (constructed in useChatManagers / session-manager)
// that maps a tool_use block to its implementation. This file keeps the small /
// built-in-file tools and the dispatch surface the engine calls; the larger
// per-domain implementations live in executors/* (pick_tool, spawn_agent,
// memory/conversation/knowledge/experience) behind the ToolExecContext
// interface. Results flow back through the injected addToolResult callback
// (which owns the global context-size guardrail) — executors themselves no
// longer truncate.

import { getHost } from './host'
import { execGitTool } from './engine/git-tools'
import type { ToolUseBlock } from '../types/agent'
import type { AgentEngineOptions } from './AgentEngine'
import type { SpawnSubAgentConfig, SubAgentHandle } from './agent-utils'
import type { Plan } from '../../../shared/types/plan'
import type { CodeGraphExploreFile, CodeGraphGroup, CodeGraphInput, CodeGraphRow } from '../../../shared/types/code-graph'
import { writeFileChunked, resolveToolFilePath } from './agent-utils'
import { buildCommandFromSkillInput, withDefaultSearchDir, SEARCH_CONTEXT_MAX } from './command-builder'
import { SkillKeywordAgent, SkillSelectionAgent } from './one-shot-agent'
import { saveImagesInText } from './image-utils'
import type { ToolExecContext } from './executors/context'
import type { SkillDefinition } from '../skills/types'
import { execPickTool as pickToolImpl } from './executors/pick-tool'
import { execSpawnAgent as spawnAgentImpl } from './executors/spawn-tool'
import type { SubagentRunner } from './engine/subagent-runner'
import { formatInspectResult, INSPECT_RESULT_TOKEN_BUDGET } from './office-inspect-format'
import { formatOfficeReadResult } from './office-read-format'
import { formatOfficeSearchResult } from './office-search-format'
import type { OfficeReadResult } from '../../../shared/office/ops'
import { formatOcrResult } from './ocr-result-format'
import { detectVerifyCommands, isSourceFilePath, isVerifyExecCommand, officeSpotCheckHint, summarizeTestOutput, verifyStreakHint, VERIFY_STREAK_THRESHOLD } from './verify-loop'
import { buildUnifiedDiff } from '../../../shared/diff/unified'
import { SessionFileLedger } from '../../../shared/agent-session/file-changes'
import { editAmbiguousError, editMissError, findOccurrenceSpans, staleFileError } from '../../../shared/diff/edit-similarity'
import { adjustRangesAfterEdit, buildReadLedgerEntry, formatReadCoverage, rangeContainsSpan, type ReadLedgerEntry, type ReadRange } from '../../../shared/diff/read-coverage'
import { experienceSummaryOf, stripRecurrenceSection } from '../../../shared/experience/summary'
import { buildExploreSummarySurface, buildGraphGroupsSurface, buildGraphSurface, buildModulesSurface, buildSearchSurface } from './executors/ui-surfaces'
import { tCurrent } from '../i18n'

// ── 会话改动行数（0.5.3 阶段 C 半刀，2026-12-03）──────────────────────────
// 汇总条的 +/- 必须与 edit 卡片同源：edit 的 old_str/new_str 走
// replaceSegment 的 buildUnifiedDiff + countTextLines 口径，卡片同源。
// 计不了数的形态不传 delta，由台账把该文件降级为「未知」——面板单独报数，
// 不混进合计。

/** Text block → its line count. A trailing newline does not mint an empty line:
 *  'a\nb\n' is two lines, '' is none. */
/** Whether an office_read result covered the WHOLE file (not a paged slice,
 *  outline, sheet inventory or single slide). Only a complete read licenses
 *  office_edit / overwriting the file — a partial read answers questions but
 *  does not show the current bytes. Anything the result cannot prove complete
 *  is treated as partial (fail closed). */
function isOfficeReadComplete(
  result: OfficeReadResult,
  req: { offset?: number; outline?: boolean; slide?: number },
): boolean {
  const d = result.details ?? {}
  if (result.format === 'docx') {
    if (req.outline === true) return false
    if (d.nextOffset !== undefined) return false
    if ((req.offset ?? 1) > 1) return false
    if (d.paragraphCount === undefined) return false
    if (d.paragraphCount === 0) return true
    return Array.isArray(d.paragraphs) && d.paragraphs.length >= d.paragraphCount
  }
  if (result.format === 'xlsx') {
    if (!d.sheet) return false
    if (d.startRow !== 1 || d.startColumn !== 1) return false
    if (d.endRow === undefined || d.totalRows === undefined || d.endRow < d.totalRows) return false
    if (d.columnCount === undefined || d.totalColumns === undefined || d.columnCount < d.totalColumns) return false
    return true
  }
  if (result.format === 'pptx') {
    if (req.outline === true || req.slide != null) return false
    if (!Array.isArray(d.slides)) return false
    if (d.slideCount === undefined || d.slides.length < d.slideCount) return false
    return true
  }
  return false
}

function countTextLines(text: string): number {
  if (text === '') return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

// ── 会话 diff 段（0.5.3 阶段 C 另一半）─────────────────────────────────
// 台账在计数的同一批位上留下 unified 文本段（引擎内存；事件/快照只带计数的
// 在案裁定不破），「只看改动」面板按需拉单文件的段，拼出「本次改动」的会话
// 视角 diff。段与卡片同源：edit old/new 走 buildUnifiedDiff——卡片模型同一
// 入口；write 新建/追加是全加行（行数与 countTextLines 同一套「尾换行不算
// 一行」口径）。office/导出/脚本写入既无计数也无段——按钮不出、面板不撒谎。

/** write 新建/追加的展示段：全加行。追加形态不伪造基底行号（executor 只有
 *  stat、没有旧行数），新建形态给真实的 -0,0 基底。空内容无段。 */
function writeSegment(content: string, append: boolean): string {
  const lines = content === '' ? [] : content.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length === 0) return ''
  const body = lines.map((line) => `+${line}`).join('\n')
  return append ? body : `@@ -0,0 +1,${lines.length} @@\n${body}`
}

/** edit old/new 的展示段：与卡片同一 buildUnifiedDiff。multi 替换 N 处只示
 *  一处的 hunk（N 份重复只会灌水），N>1 时加一行朴素说明。两侧相同无段。 */
function replaceSegment(oldStr: string, newStr: string, times: number): string {
  const diff = buildUnifiedDiff(oldStr, newStr)
  if (diff === '') return ''
  return times > 1 ? `（共 ${times} 处替换，示一处）\n${diff}` : diff
}


import { execRecallTool, execMemoryTool, execToolResultSearchTool, execSkillCommand } from './executors/domain-tools'
import { execStageFinishTool } from './executors/stage-finish-tool'
import { MAX_READ_RESULT_TOKENS, READ_DEFAULT_LINE_LIMIT, READ_MAX_LINE_LIMIT } from './engine/engine-constants'
import { execInstallTool } from './executors/install-tool'
import { execCreateSubPlanTool } from './executors/create-sub-plan-tool'
import type { SplitChildSpec } from '../../../shared/plan/split-proposal'
import type { PipelineContract } from '../../../shared/workflow/contract'
import { serializeScriptFences } from '../../../shared/experience/script-fence'
import { isLivePage, type MemoryPageRecord } from '../../../shared/memory-pages'

export type SpawnSubAgentFn = (config: SpawnSubAgentConfig) => Promise<SubAgentHandle>
export { UI_PREVIEW_MAX } from './executors/context'

// ── Remaining per-tool limits ───────────────────────────────────────
// Executors no longer truncate tool results for context — the global guardrail
// in AgentEngine (MAX_TOOL_RESULT_TOKENS) is the single backstop, and read
// rides it with a dedicated higher budget (MAX_READ_RESULT_TOKENS) instead of
// the 4K default, since reading a file IS the task. These limits stay only
// where they serve a non-context purpose: UI previews (see
// executors/context.ts) and the read tool's paging (an intrinsic part of how
// the model reads large files). The two paging numbers live in
// engine-constants (2026-10-29): command-builder clamps the SAME page with
// them, and one source of truth is what keeps that seam honest.

/** webfetch 的结果信封（PLAN-tool-issues #2，2026-10-28）。默认套 `--- WebFetch ---`
 *  元数据头；`raw: true` 直出 body——元数据头曾让 JSON/API 调用方的 parse 必崩
 *  （原库 19 会话 ~30 次，2026-07 起），只能迂回 exec+curl。`maxLength` 在这里才
 *  真实生效：schema 一直 advertised 它、执行器却从未读过（死参数）。超长时截前
 *  N 字符并标注原长；raw 下也标——截过的 body 本就不再是合法 JSON，不标只会让
 *  模型盲猜。全局护栏（MAX_TOOL_RESULT_TOKENS + tmp/trunc 落盘）仍是最终后盾。 */
export function buildWebFetchDisplay(
  url: string, method: string, result: string, opts: { raw?: boolean; maxLength?: number } = {},
): string {
  const max = Number(opts.maxLength)
  const clipped = Number.isFinite(max) && max > 0 && result.length > max
  const body = clipped ? result.slice(0, max) : result
  const clipNote = clipped
    ? `\n\n[Clipped by maxLength: showing ${max.toLocaleString()} of ${result.length.toLocaleString()} chars]`
    : ''
  if (opts.raw) return body + clipNote
  return `--- WebFetch ---\n  URL: ${url}\n  Method: ${method}\n  Size: ${result.length.toLocaleString()} chars\n--- End WebFetch ---\n\n${body}${clipNote}`
}

/** read 的行号前缀（2026-10-28，cat -n 同款）：绝对行号 + tab 前缀给模型一个
 *  跨回合共享的坐标系——「改 350 行附近」成为合法表达，重读定位也少一次
 *  offset 试错。前缀是坐标不是内容：手册教模型 edit 的 old_str/new_str 与
 *  write 的 content 一律不带前缀（read/edit 两本手册各有一句回声）。 */
/** Split page content into lines, where ONE trailing newline is a line
 *  TERMINATOR, not a new blank line (2026-10-29). `head`, PowerShell and the
 *  markdown converters all end their output with `\n`; a bare `split('\n')`
 *  counted that as an extra empty line, so a 600-line page numbered 601 lines
 *  and its metadata header claimed 601. Numbering, the converted-format line
 *  count and the header's delivered-line count all ride this one shape. */
function splitReadLines(content: string): string[] {
  if (!content) return []
  return (content.endsWith('\n') ? content.slice(0, -1) : content).split('\n')
}
export function numberReadLines(content: string, startLine: number): string {
  if (!content) return content
  return splitReadLines(content).map((line, i) => `${String(startLine + i).padStart(6)}\t${line}`).join('\n')
}
/** edit 落点回执的呈现（2026-11-29）：`Now at line N:` + 编号后的 ≤5 行新正文
 *  （svcEditFile 的 contextAfter；startLine 是首个替换点的 1-based 行号）。 */
function formatEditContextAfter(ctx?: { startLine: number; text: string }): string {
  if (!ctx || !ctx.text) return ''
  return `\nNow at line ${ctx.startLine}:\n${numberReadLines(ctx.text, ctx.startLine)}`
}
/** write's soft size gate (2026-10-27): the manual's ≤5KB advice, echoed in
 *  the result past this mark — a hint, never a rejection. */
const WRITE_SOFT_LIMIT_BYTES = 5 * 1024

/** search/find 的交付行帽（2026-11-29 去 shell 化）：旧 shell 路径的
 * `head -100` 语义原样保留，只是截断从静默变成一句诚实说明。 */
const SEARCH_RESULT_CAP = 100

/** office_edit's write ops per format — the validator runs BEFORE the host
 *  call (the services back up + snapshot before applying, so a batch that
 *  could never apply is refused here), and the read-shaped ops office_read
 *  took over get their migration hint instead of a backup for nothing. */
const OFFICE_EDIT_OPS: Record<'docx' | 'xlsx' | 'pptx', ReadonlySet<string>> = {
  docx: new Set(['replace_text', 'insert_paragraph', 'delete_paragraph', 'set_paragraph_style', 'format_text', 'insert_image', 'insert_table_row', 'delete_table_row']),
  xlsx: new Set(['set_cell', 'find_replace', 'add_row', 'set_style', 'set_column_width', 'freeze_panes']),
  pptx: new Set(['replace_text', 'set_shape_text', 'format_text', 'set_shape_fill', 'set_slide_background', 'set_shape_geometry']),
}

/** UTF-8 byte length of a string. `String.length` counts UTF-16 code units,
 *  which for CJK-heavy content reads ~50% under the bytes actually hitting
 *  the disk — a correct write reported as a truncated one (2026-09-27). */
function utf8ByteLength(s: string): number {
  return new TextEncoder().encode(s).length
}

/**
 * The pick_skill result envelope. The **Location:** line is what makes a body
 * that names companion files (the office skill's `references/`) usable: it is
 * the one anchor the model has for deriving "same directory" paths. The body is
 * read from DISK at call time (see freshSkillDefinition), so the envelope and
 * the file the Location line advertises are the same text. Omitted when the
 * engine has no skillsDir rather than printing a wrong absolute path.
 */
function formatSelectedSkill(name: string, definition: SkillDefinition, skillsDir?: string): string {
  const location = skillsDir ? `\n**Location:** ${skillsDir}/${name}/SKILL.md` : ''
  return `## Selected Skill: ${name}\n\n**Description:** ${definition.description}\n**Category:** ${definition.category}${location}\n\n### Instructions\n${definition.systemPrompt || '(no instructions)'}`
}

// ── pick_skill 的经验段（PLAN-experience-sop B，2026-10-26）──
// 一阶段经验产出即可被拉取（裁定二）：候选表在已启用技能之外追加活经验页，
// 选中返回页正文信封。拉取面扩源、不搬家——经验页继续住在 memory_pages，
// 不落盘、不进注册表，草稿语义原样保留。开关态（2026-10-27，经验卡与技能卡同款
// 开关）镜像技能的语义：候选表只列启用页（getEnabledSkills 同款），显式按名拉取
// 仍能解析停用页（getSkill 同款）。

/** 活经验索引 TTL（matchExperiences 同款先例）。 */
const EXP_CANDIDATE_TTL_MS = 60_000
let expCandidateCache: { at: number; pages: MemoryPageRecord[] } | null = null

/** tests/probes 的复位钩子：60s TTL 缓存在同进程的用例间会串味。 */
export function resetExperienceCandidateCache(): void {
  expCandidateCache = null
}

/** 活页全集（含停用）——按名解析的查找面，也是候选表的唯一来源。
 *
 *  用户裁定（2026-11-12）：技能中心经验板块显示的经验必须全部可被 pick_skill 读取。
 *  此处曾 `slice(0, EXP_CANDIDATE_MAX=30)` —— 一份缓存同时喂两个面，截断把查找面也
 *  一起砍了：面板的 66 条里只有 updated_at 最新的 30 条能按名解析，其余即便报出准确
 *  标题也返回 not found，且无任何提示。帽移除后查找面与候选表同源于全量活页，
 *  intent 候选表按 enabled 过滤（见 enabledExperiencePages），代价是候选表随经验数
 *  线性增长。2026-11-12 起经验真源是磁盘 EXPERIENCE.md，候选表的摘要来自
 *  description（迁移时由 `## 背景` 首段兜底补齐），不再是页面上恒空的 summary 列。 */
async function liveExperiencePages(): Promise<MemoryPageRecord[]> {
  const now = Date.now()
  if (!expCandidateCache || now - expCandidateCache.at >= EXP_CANDIDATE_TTL_MS) {
    try {
      const all = await getHost().listExperienceFiles()
      expCandidateCache = { at: now, pages: all.filter(isLivePage) }
    } catch {
      return expCandidateCache?.pages ?? []
    }
  }
  return expCandidateCache.pages
}

/** 候选表只列启用页（技能侧的 getEnabledSkills 对应物）。只有显式 false 才算停用——
 *  字段缺席（旧主进程的记录）读作启用，与存储层「显式 0 才停用」同口径。 */
async function enabledExperiencePages(): Promise<MemoryPageRecord[]> {
  return (await liveExperiencePages()).filter((p) => p.enabled !== false)
}

function experienceCandidateLine(p: MemoryPageRecord): string {
  const head = experienceSummaryOf(p, 120).slice(0, 120)
  return `- [experience] ${p.title}: ${head}`
}

/** 解析序即判词（B2）：title 精确优先，其次 alias——同名时已安装技能在调用侧
 *  先赢，这里只接技能注册表未命中的名字。 */
async function resolveExperiencePage(name: string): Promise<MemoryPageRecord | null> {
  const pages = await liveExperiencePages()
  const want = name.trim().toLowerCase()
  if (!want) return null
  return pages.find((p) => p.title.toLowerCase() === want)
    ?? pages.find((p) => p.aliases.some((a) => a.toLowerCase() === want))
    ?? null
}

/** 经验信封（B3）：经验已 SKILL 化，真源是 `~/.pulsemind/experience/<id>/EXPERIENCE.md`，
 *  所以补回 **Location:** 行 —— 与技能信封同一条纪律（信封与广告文件同文）。
 *  正文 = 页 body 全文；脚本反向序列化回 `### File:` 围栏；尾行是数据指针。 */
function formatSelectedExperience(p: MemoryPageRecord): string {
  const scripts = p.files && p.files.length > 0 ? `${serializeScriptFences(p.files)}\n\n` : ''
  const summaryText = experienceSummaryOf(p)
  const summary = summaryText ? `**Summary:** ${summaryText}\n` : ''
  const location = p.filePath ? `**Location:** \`${p.filePath}\`\n` : ''
  const source = p.sourceConversationId ?? 'unknown'
  // 旧版 reinforce 追加在正文末尾的「## 重现记录」叙述不进模型信封（现记账在流水表）。
  const body = stripRecurrenceSection(p.body)
  return `## Experience: ${p.title}\n\n${location}${summary}${scripts}${body}\n\n(source: ${source}, extracted ${p.updatedAt.slice(0, 10)}, maturity: ${p.maturity})`
}

/** B5 使用侧记账：pick 是有意图的拉取，才是干净的 touch 点（hint 触达刻意
 *  不记——逐回合 substring 命中太噪；recall 的记账在 searchMemoryPages 尾部）。 */
async function touchExperiencePage(id: string): Promise<void> {
  try { await getHost().touchMemoryPage(id) } catch { /* 记账失败不影响取用 */ }
}

/** 技能侧的同款记账（2026-10-27，技能卡「使用 N 次」）：选中已注册技能时 +1。
 *  不 await——信封先回给模型，计数失败只记日志。 */
function touchSkillUse(name: string): void {
  void (async () => {
    try { await getHost().recordSkillUse(name) } catch { /* 记账失败不影响取用 */ }
  })()
}

export class ToolExecutor implements ToolExecContext {
  constructor(
    /** @internal shared with the executors/* modules via ToolExecContext */
    opts: AgentEngineOptions,
    private mcpToolOwner: Map<string, string>,
    /** @internal shared with the executors/* modules via ToolExecContext */
    skillKeywordAgent: SkillKeywordAgent,
    private skillSelectionAgent: SkillSelectionAgent,
    /** @internal shared with the executors/* modules via ToolExecContext */
    addToolResult: (toolUseId: string, content: string, isError: boolean, imageData?: string, maxTokens?: number, ui?: import('../../../shared/ui-surface/types').SurfaceDescriptor) => void,
    /** @internal shared with the executors/* modules via ToolExecContext */
    notify: () => void,
    onProcessStart?: (pid: string) => void,
    /** @internal shared with the executors/* modules via ToolExecContext */
    spawnSubAgent?: SpawnSubAgentFn,
    /** @internal live plan accessor for the spawn_agent planNode linkage */
    getPlan?: () => Plan | null,
    /** @internal records the sub-conversation a plan node's spawn runs in */
    linkPlanNode?: (ref: string | number, subConvId: string) => void,
    beginPlanNodeExecution?: ToolExecContext['beginPlanNodeExecution'],
    updatePlanNodeExecution?: ToolExecContext['updatePlanNodeExecution'],
    /** @internal spawn_agent calls in the current round — the shared envelope
     *  budget's denominator (see executors/spawn-tool.ts spawnEnvelopeBudget) */
    spawnBatchTotal?: () => number,
    /** @internal CAS the delivered node's output onto the plan as its handoff */
    recordNodeHandoff?: ToolExecContext['recordNodeHandoff'],
    /** @internal nested-dispatch discriminator, read at call time (the engine
     *  flag is set after this constructor runs — see ToolExecContext) */
    isSpawnedSubAgent?: () => boolean,
    /** @internal PLAN-plan-split P3: the plan's third write policy, from the
     *  spawn choke point's proposal branch */
    mergeSplitProposal?: ToolExecContext['mergeSplitProposal'],
    /** @internal PLAN-plan-exchange E3: stamp the node's delivered report */
    recordNodeReport?: ToolExecContext['recordNodeReport'],
  ) {
    this.opts = opts
    this.addToolResult = addToolResult
    this.notify = notify
    this.onProcessStart = onProcessStart
    this.spawnSubAgent = spawnSubAgent
    this.getPlan = getPlan
    this.linkPlanNode = linkPlanNode
    this.beginPlanNodeExecution = beginPlanNodeExecution
    this.updatePlanNodeExecution = updatePlanNodeExecution
    this.spawnBatchTotal = spawnBatchTotal
    this.recordNodeHandoff = recordNodeHandoff
    this.isSpawnedSubAgent = isSpawnedSubAgent
    this.mergeSplitProposal = mergeSplitProposal
    this.recordNodeReport = recordNodeReport
  }

  opts: AgentEngineOptions
  addToolResult: (toolUseId: string, content: string, isError: boolean, imageData?: string, maxTokens?: number, ui?: import('../../../shared/ui-surface/types').SurfaceDescriptor) => void
  notify: () => void
  onProcessStart?: (pid: string) => void
  spawnSubAgent?: SpawnSubAgentFn
  subagentRunner?: SubagentRunner
  getPlan?: () => Plan | null
  linkPlanNode?: (ref: string | number, subConvId: string) => void
  beginPlanNodeExecution?: ToolExecContext['beginPlanNodeExecution']
  updatePlanNodeExecution?: ToolExecContext['updatePlanNodeExecution']
  spawnBatchTotal?: () => number
  recordNodeHandoff?: ToolExecContext['recordNodeHandoff']
  isSpawnedSubAgent?: () => boolean
  mergeSplitProposal?: ToolExecContext['mergeSplitProposal']
  recordNodeReport?: ToolExecContext['recordNodeReport']
  /** create_sub_plan's bridge to the PARENT plan (v2 R6), assigned by
   *  spawn-manager AFTER construction — the executor is built before the
   *  sub-engine knows its parent. Present only when opts.spawnPlanSplit is
   *  set; createSubPlan gates on both. */
  parentPlanMerge?: ToolExecContext['createSubPlan']

  /** Read-before-write ledger (2026-10-27, user ruling): paths whose bytes the
   *  model has seen THIS session, keyed by resolveWorkspacePath's spelling —
   *  read/write/edit all resolve through the same function, so the string
   *  match is exact (`~` passes through unexpanded on both sides, so a read
   *  of `~/x` does not license an edit spelled as the absolute path; the
   *  rejection message teaches the recovery). The value is the getFileStat
   *  mtime+size signature at read/write time, so the ledger answers not just
   *  "was it read" but "is that read still current" — an external writer
   *  (user's editor, git, a build step) stales the entry and the gate demands
   *  a re-read. Gated: `edit`/`patch` (both forms) and overwriting `write`;
   *  append and new-file writes stay free. One ToolExecutor per engine (and
   *  each sub-agent constructs its own), so the ledger is naturally
   *  per-session and a parent's reads never license a sub-agent's edit.
   *  @internal not `private` on purpose — tests seed it directly to exercise
   *  the gated branches without driving a real read first (the same
   *  reach-in shape spawn-manager uses for parentPlanMerge). */
  readFilePaths = new Map<string, ReadLedgerEntry>()

  /** Session read counts per resolved path (PLAN-lazy-tool-call §13-A): the
   *  partial-window footer reports "read #N of this file this session". */
  readCounts = new Map<string, number>()

  private noteFileRead(filePath: string): number {
    const n = (this.readCounts.get(filePath) ?? 0) + 1
    this.readCounts.set(filePath, n)
    return n
  }

  /** 会话文件变更台账（2026-10-28 工作区树会话改动着色）: every path this
   *  session's write/edit/patch/office_edit/office_export SUCCEEDED on, with
   *  created|modified decided at first touch (SessionFileLedger). Unlike
   *  readFilePaths this is per SESSION, not per engine: spawn-manager hands each
   *  sub-engine its parent's instance (shared by reference — nested spawns roll
   *  up through the chain, and a sub-engine evicted from the follow-up LRU
   *  loses nothing), because the tree paints what the CONVERSATION did, whoever
   *  did it. A display record, not an authorization record — the read gate's
   *  per-engine shape is deliberate and this one does not copy it. Shell-side
   *  writes (a script's own output files) are outside it; exec's file-write gate
   *  keeps the model's direct writes on the tool path anyway. */
  fileChanges = new SessionFileLedger()

  // ── Verify-loop soft gate state (2026-10-27, agent/verify-loop.ts) ──
  // Per-session like readFilePaths (one executor per engine): consecutive
  // source-file edits arm the streak, a verify-shaped exec resets it, and the
  // hint fires ONCE per session — a repeat nudge is noise, and noise teaches
  // the model to ignore the channel. The office branch counts successful
  // office_edit batches separately (its verification is reading back, and the
  // first batch already ended in a read).
  private sourceEditsSinceVerify = 0
  private verifyHintFired = false
  private officeEditBatches = 0
  private officeCheckHintFired = false

  /** spawn_agent's free-form dispatch ledger (see ToolExecContext.spawnTaskResults).
   *  @internal not `private` on purpose — tests seed it to exercise the
   *  re-dispatch gate without driving a real spawn first. */
  spawnTaskResults = new Map<string, 'completed' | 'failed' | 'aborted'>()

  /** agentId 续聊回调（2026-10-28 续聊原语）：由 AgentEngine 构造后晚接线到
   *  其 spawn-manager 的 completedSubAgents 注册表（parentPlanMerge 同款）；
   *  absent（旧测试桩）时续聊统一落「not warm」拒绝。 */
  followUpSubAgent?: (subConvId: string, task: string) => SubAgentHandle | null

  /** 后台命令名台账的接线口（PLAN-background-tasks D，见
   *  ToolExecContext.registerBackgroundCommand）：由 AgentEngine 构造后晚接线
   *  （followUpSubAgent 同款）；absent（旧测试桩）时后台通道只跑不记名。 */
  registerBackgroundCommand?: (pid: number, command: string) => void

  /** finish_stage 的落点（2026-11-11 阶段完成协议）：由 AgentEngine 构造后
   *  晚接线；absent（旧测试桩）时工具报不可用，而不是静默成功。 */
  recordStageFinish?: (contract: PipelineContract) => void

  updateOptions(opts: AgentEngineOptions): void {
    this.opts = opts
  }

  // ── Private helpers ──────────────────────────────────────────────────

  /**
   * The disk-fresh definition for the pick_skill envelope. The registry holds
   * launch-time definitions and never refreshes, but the envelope's
   * **Location:** line points at the file — a SKILL.md hand-edited mid-session
   * ("a user edit wins"), or seed-upgraded by ensureBuiltInSkills after an app
   * update, must be the body the model reads, or the envelope and the file it
   * advertises tell two different stories. Falls back to the registry copy
   * when the read fails or the file is gone (deleted mid-session): the
   * registry definition is then the only description there is.
   */
  private async freshSkillDefinition(name: string, fallback: SkillDefinition): Promise<SkillDefinition> {
    try {
      return (await getHost().installSkill(name)) ?? fallback
    } catch {
      return fallback
    }
  }

  /** Resolve relative file_path against workspaceDir when set. `~` passes
   *  through untouched: the main process's normalizeUserPath is the authority,
   *  and joining it here would spell a literal `<workspace>/~/...` directory.
   *  Delegates to the shared pure helper so the protected-path gate (the
   *  approval side) matches paths in exactly this coordinate system. */
  private resolveWorkspacePath(filePath: string): string {
    return resolveToolFilePath(filePath, this.opts.workspaceDir)
  }

  /** The stale half of the read-before-write gate: the ledger entry must
   *  still match disk. Mirrors main-side STALE_FILE_ERROR's wording
   *  (file-ops.ts) so both surfaces teach the same recovery — this gate owns
   *  the window BETWEEN the model's read and its edit/write, while
   *  statSignature owns the read-modify-write window inside one svc op. */
  /** Partial reads satisfy "has seen some bytes" but not "may edit/replace":
   *  a pattern hit or one page is a window into the file, not its contents.
   *  The error carries the accumulated line ranges so the model knows exactly
   *  which pages remain (offset=1/no pattern/EOF used to be a blind loop). */
  private assertNotPartialRead(fp: string, rec: ReadLedgerEntry): void {
    if (rec.partial) {
      throw new Error(`${fp} was only partially read in this session — read the whole file before editing or replacing it (offset=1, no pattern, until EOF).${formatReadCoverage(rec)}`)
    }
  }

  /** Range relaxation for edit: a partial read still licenses a UNIQUE
   *  old_str whose whole line span sits inside what the model actually read
   *  (and the file is still the mtime/size that was read). Overwrites,
   *  multi-replacements and office edits keep the strict full-read rule. */
  private async checkPartialEdit(
    fp: string,
    rec: ReadLedgerEntry,
    oldStr: string,
    newStr: string,
    multi: boolean,
  ): Promise<
    | { allowed: true; startLine: number; endLine: number; oldStr: string; newStr: string }
    | { allowed: false; normalized?: string; normalizedOld?: string; total?: number; spans?: Array<{ startLine: number; endLine: number }>; reason: 'no-ranges' | 'read-failed' | 'multi' | 'count' | 'outside' }
  > {
    if (multi) return { allowed: false, reason: 'multi' }
    if (!rec.ranges || rec.ranges.length === 0) return { allowed: false, reason: 'no-ranges' }
    let current: string | null | undefined
    try {
      const host = getHost() as unknown as { readFile?: (filePath: string) => Promise<string | null> }
      if (typeof host.readFile === 'function') current = await host.readFile(fp)
    } catch { current = undefined }
    if (typeof current !== 'string') return { allowed: false, reason: 'read-failed' }
    const normalized = current.replace(/\r\n/g, '\n')
    const normalizedOld = oldStr.replace(/\r\n/g, '\n')
    const normalizedNew = newStr.replace(/\r\n/g, '\n')
    const { total, spans } = findOccurrenceSpans(normalized, normalizedOld)
    if (total !== 1) {
      return {
        allowed: false,
        reason: 'count',
        normalized,
        normalizedOld,
        total,
        spans: spans.map((s) => ({ startLine: s.startLine, endLine: s.endLine })),
      }
    }
    const span = spans[0]
    if (!rangeContainsSpan(rec.ranges, span.startLine, span.endLine)) {
      return {
        allowed: false,
        reason: 'outside',
        normalized,
        normalizedOld,
        total,
        spans: [{ startLine: span.startLine, endLine: span.endLine }],
      }
    }
    return {
      allowed: true,
      startLine: span.startLine,
      endLine: span.endLine,
      oldStr: normalizedOld,
      newStr: normalizedNew,
    }
  }

  private async assertUnchangedOnDisk(
    fp: string,
    cur: { mtime: string; size: number } | null,
    rec: { mtime: string; size: number },
    needle?: string,
  ): Promise<void> {
    if (!cur || cur.mtime !== rec.mtime || cur.size !== rec.size) {
      // Enriched stale error: read the current disk text (best effort) so the
      // model gets the actual line numbers + matching snippet instead of
      // paying a full re-read just to locate its anchor again.
      let current: string | null | undefined
      try {
        const host = getHost() as unknown as { readFile?: (filePath: string) => Promise<string | null> }
        if (typeof host.readFile === 'function') current = await host.readFile(fp)
      } catch { current = undefined }
      throw new Error(staleFileError(fp, current, needle))
    }
  }

  /** Post-success ledger refresh: the op's own mtime bump must not
   *  stale-reject the NEXT edit/write on the same file. Stat failure keeps
   *  the old entry — the gate re-checks it on the next use anyway.
   *  `preserve` keeps a range-licensed edit from laundering a partial read
   *  into a full one (which would suddenly license write/overwrite). */
  private async refreshReadSignature(fp: string, preserve?: Pick<ReadLedgerEntry, 'partial' | 'ranges' | 'totalLines'>): Promise<void> {
    try {
      const s = await getHost().getFileStat(fp)
      if (s) {
        const entry: ReadLedgerEntry = { mtime: s.mtime, size: s.size }
        if (preserve?.partial) {
          entry.partial = true
          if (preserve.ranges) entry.ranges = preserve.ranges
          if (preserve.totalLines != null) entry.totalLines = preserve.totalLines
        }
        this.readFilePaths.set(fp, entry)
      }
    } catch { /* the old entry stands */ }
  }

  /** explore source blocks count as reading the shown ranges (2027-01-02 第四刀).
   *  `code_index explore` returns verbatim line-numbered source just like `read`;
   *  feeding its block ranges through the same buildReadLedgerEntry keeps the
   *  read-before-write gate honest: a unique edit whose old_str lies inside a
   *  shown block passes without a separate `read`, while an overwrite or multi
   *  edit still requires full coverage (explore blocks spanning the whole file
   *  clear the partial flag). Best-effort: stat failure leaves the gate closed. */
  async noteExploreReads(files: CodeGraphExploreFile[]): Promise<void> {
    const byPath = new Map<string, { ranges: ReadRange[]; totalLines: number }>()
    for (const f of files) {
      const fp = this.resolveWorkspacePath(f.path)
      let acc = byPath.get(fp)
      if (!acc) {
        acc = { ranges: [], totalLines: f.totalLines }
        byPath.set(fp, acc)
      }
      for (const b of f.blocks) acc.ranges.push({ start: b.startLine, end: b.endLine })
    }
    for (const [fp, { ranges, totalLines }] of byPath) {
      try {
        const st = await getHost().getFileStat(fp)
        if (!st || st.isDirectory) continue
        this.readFilePaths.set(fp, buildReadLedgerEntry({
          previous: this.readFilePaths.get(fp),
          mtime: st.mtime,
          size: st.size,
          totalLines,
          ranges,
          offset: 1,
        }))
      } catch { /* best-effort ledger reconciliation; the read gate still applies */ }
    }
  }

  /** Compaction reconciliation: the summary carries an inventory of files the
   *  model already read, but the in-memory ledger can be empty after an engine
   *  restart/rehydrate. Re-seed those paths with their CURRENT disk signature
   *  so a later edit is not rejected with "read it first" for a file the
   *  model demonstrably read before the context was compacted. Stat failures
   *  skip silently — the normal read gate still applies. */
  async noteCompactionReadPaths(paths: string[]): Promise<void> {
    for (const raw of paths) {
      try {
        const fp = this.resolveWorkspacePath(raw)
        const s = await getHost().getFileStat(fp)
        if (s && !s.isDirectory) this.readFilePaths.set(fp, { mtime: s.mtime, size: s.size })
      } catch { /* best-effort ledger reconciliation */ }
    }
  }

  /** The verify streak's write-side half: a successful source-file edit/write
   *  bumps the counter and, on crossing the threshold in a workspace that
   *  DETECTS verify commands, appends the once-per-session hint. Deliberately
   *  a note, never a rejection (the 2026-10-27 soft-gate shape): a legit
   *  multi-file change must not be blocked, the hint only makes the un-run
   *  verification visible at the moment the model decides what to do next.
   *  No manifests → the gate disarms itself (counter reset, no hint) — an
   *  office session never sees this machinery. Non-source paths (notes,
   *  deliverables, the .pulsemind scratch namespace) never count. */
  private async noteSourceEdit(fp: string, text: string): Promise<string> {
    return this.noteSourceEdits([fp], text)
  }

  /** Multi-file variant: one atomic call counts as ONE source edit no matter
   *  how many source files it touched — the streak measures "edits since a
   *  verification ran", and a single tool call is one such moment. */
  private async noteSourceEdits(fps: string[], text: string): Promise<string> {
    if (!fps.some((p) => isSourceFilePath(p))) return text
    this.sourceEditsSinceVerify++
    if (this.sourceEditsSinceVerify < VERIFY_STREAK_THRESHOLD || this.verifyHintFired) return text
    this.sourceEditsSinceVerify = 0
    const cmds = this.opts.workspaceDir ? await detectVerifyCommands(this.opts.workspaceDir) : []
    if (cmds.length === 0) return text
    this.verifyHintFired = true
    return `${text}\n${verifyStreakHint(cmds)}`
  }

  /** The streak's exec-side reset, called from BOTH exec dispatch points
   *  (execSkillCommand's auto path and approveTool's released-shell path) so
   *  a verification the model DID run — auto or approved — clears the count.
   *  Matching lives in isVerifyExecCommand; a failed test run resets too —
   *  the failure itself is the model learning the change doesn't work. */
  noteVerifyExec(command: string): void {
    if (isVerifyExecCommand(command)) this.sourceEditsSinceVerify = 0
  }

  /** PLAN-lazy-tool-call §13-A (optional pointer, script-steering shape):
   *  when a shell command starts with a content-search/listing utility and its
   *  output is substantial, append ONE pointer line to the result — the native
   *  `search` / `find` tools return line-numbered results without shell
   *  quoting. Once per session; happy path (any other command) is zero-cost. */
  private shellRoutingHintShown = false
  maybeShellRoutingHint(command: string, text: string): string {
    if (this.shellRoutingHintShown || text.length < 1200) return text
    // Strip leading env assignments (`FOO=1 grep ...`) before the command word.
    const first = command.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/, '').split(/[\s;|&]+/)[0] || ''
    const isRouting = first === 'grep' || first === 'egrep' || first === 'fgrep' || first === 'rg' || first === 'ls' || first === 'find'
    if (!isRouting) return text
    this.shellRoutingHintShown = true
    return `${text}\n[tip: content search has a native tool — \`search\` (line-numbered, truncation-aware) and \`find\` (paths by glob) avoid shell quoting.]`
  }

  /** The office branch: after the session's SECOND successful office_edit
   *  batch (the first already ended in the read that licensed it), append the
   *  read-back hint once. One batch is too early to teach; a third is too
   *  late — the second is where the edit→verify loop should form. */
  private noteOfficeEdit(text: string): string {
    this.officeEditBatches++
    if (this.officeEditBatches < 2 || this.officeCheckHintFired) return text
    this.officeCheckHintFired = true
    return `${text}\n${officeSpotCheckHint()}`
  }

  /** Format exec tool result with exit code and stdout/stderr separation. No truncation — the global guardrail in addToolResult caps it. */
  /** Format exec tool result with exit code and stdout/stderr separation. No truncation — the global guardrail in addToolResult caps it.
   *  @internal shared with the executors/* modules via ToolExecContext */
  formatExecResult(exitCode: number | null, stdout: string, stderr: string, cwd?: string): string {
    // Normalize line endings (Windows PowerShell uses \r\n)
    stdout = stdout.replace(/\r\n/g, '\n')
    stderr = stderr.replace(/\r\n/g, '\n')
    const totalLen = stdout.length + stderr.length
    const stderrLines = stderr ? stderr.split('\n').filter(l => l.trim()).length : 0

    // PLAN-lazy-tool-call §13-A (fact, not teaching): the persistent shell's
    // directory after the command rides the header, so the model reads where
    // it stands instead of re-asserting `cd x && …` every call. Absent when
    // the host does not report it (mock hosts, older bridges).
    const cwdPart = cwd ? `  |  Cwd: ${cwd}` : ''
    const header = `Exit Code: ${exitCode ?? 'signal'}  |  Total: ${totalLen.toLocaleString()} chars  |  Stderr: ${stderrLines} lines${cwdPart}`
    const parts: string[] = [header, '', '--- stdout ---', stdout || '(empty)']
    if (stderr) parts.push('', '--- stderr ---', stderr)
    // Test-output summary (2026-10-27 验证闭环): a confident runner-format
    // match earns ONE head line carrying the failure count and the first
    // failing anchor — the part of a 200-line test log a weak model needs to
    // start fixing. Purely additive (summarizeTestOutput returns null unless
    // it recognizes the format), so every other command's output is
    // byte-identical to before.
    const testSummary = summarizeTestOutput(stdout)
    if (testSummary) parts.splice(1, 0, testSummary.line)
    return parts.join('\n')
  }

  // ── Read-only tools (concurrent sync execution) ──────────────────────

  /** Extensions that markitdown can convert to markdown. */
  private static CONVERTIBLE_EXTS = new Set([
    '.pdf', '.docx', '.pptx', '.xlsx', '.xls',
    '.epub', '.msg', '.ipynb',
  ])

  /** 镜像 main 侧 ocr-extractor 的 IMAGE_EXTENSIONS：read 的图片守卫用它拒绝
   *  二进制读取并指路 ocr。两份名单必须同步（tests/ocr-layout.test.ts 钉）。 */
  private static OCR_IMAGE_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff',
  ])

  /** Format `read` tool output with file metadata header. `fileSize` undefined
   *  = the stat failed — shown as `?` so it can never read as an empty file.
   *
   *  `rawContent` is the page as it came off disk; NUMBERING HAPPENS HERE, last
   *  (2026-10-29). Presentation used to be applied by the callers, so this
   *  header measured an already-numbered string — and numbering turns one
   *  trailing newline into a phantom last line (600 delivered claimed 601).
   *  Owner of the boundary is now this function: every count reads raw bytes,
   *  the prefix is added only as the body is appended. */
  private formatReadOutput(
    filePath: string, fileSize: number | undefined, totalLines: number,
    offset: number, limit: number, rawContent: string,
    extraNote?: string, readCount = 0,
  ): string {
    const sizeStr = fileSize === undefined
      ? '?'
      : fileSize > 1024 * 1024
        ? `${(fileSize / 1024 / 1024).toFixed(1)} MB`
        : fileSize > 1024
          ? `${(fileSize / 1024).toFixed(1)} KB`
          : `${fileSize} B`
    // Deliver-side truth (2026-10-29): a header may never claim more lines
    // than the page actually carries. `Range:` is the model's only input for
    // the NEXT offset — over-reporting made it resume past lines that had
    // already been dropped, with no error anywhere in the turn.
    const delivered = splitReadLines(rawContent).length
    const pageCap = delivered > 0 ? Math.min(limit, delivered) : limit
    const readLen = totalLines ? Math.min(pageCap, Math.max(0, totalLines - offset + 1)) : pageCap
    const lines: string[] = [
      '--- File Metadata ---',
      `  Path: ${filePath}`,
      `  Size: ${sizeStr}${totalLines ? ` (${totalLines} lines)` : ''}`,
      `  Range: lines ${offset}-${offset + readLen - 1}`,
      `  Numbering: each content line is prefixed with its absolute line number ("N\\t", cat -n style) — a coordinate for referencing (e.g. "edit around line 350"), NOT part of the file. Strip the prefixes when passing text to edit old_str/new_str or write.`,
    ]
    if (extraNote) lines.push(`  Note: ${extraNote}`)
    // Presentation applied LAST, on the way out — never before a count above.
    lines.push('--- End File Metadata ---', '', numberReadLines(rawContent, offset))
    // 截断出口（dogfood 2026-11-29）：header 的 `Range:` 只说本页覆盖到哪，
    // 页尾没有一句话，模型就把「读完这一页」当成「读完文件」（实测漏读整个
    // 尾部还自述已读）。只在真被截断时补一行显式出口 + 下一跳 offset；
    // totalLines===0（行数取不到）或 offset 已越过 EOF（readLen 0）都没有可续
    // 的行，不打——否则就是一句凭空多出来的「还有 N 行」。
    if (totalLines > 0 && readLen > 0 && totalLines > offset + readLen - 1) {
      const remaining = totalLines - (offset + readLen - 1)
      lines.push('', `…[truncated: ${remaining} more line${remaining === 1 ? '' : 's'} — continue with offset=${offset + readLen}]`)
    }
    // PLAN-lazy-tool-call §13-A (fact, not teaching): a PARTIAL window ends
    // with where the model stands — range of the file, how many times this
    // file was read this session, and the fixed-string `pattern` jump (the
    // manual's old locating tutorial taught 4% adoption; the fact rides the
    // result the model actually looks at instead).
    const isPartialWindow = offset > 1 || (totalLines > 0 && readLen > 0 && totalLines > offset + readLen - 1)
    if (isPartialWindow && totalLines > 0 && readLen > 0) {
      const facts = [`lines ${offset}-${offset + readLen - 1} of ${totalLines}`]
      if (readCount > 0) facts.push(`read #${readCount} of this file this session`)
      facts.push('jump to text with pattern: "<fixed text>" (case-insensitive, returns matching regions)')
      lines.push(`…[position: ${facts.join(' · ')}]`)
    }
    return lines.join('\n')
  }

  // getLineCount（wc -l / Measure-Object 的第二次 spawn）已随 2026-11-29 的
  // 去 shell 化退役：svcReadFilePage 一次流式扫描同时带回交付行数真相。

  async execReadOnlyTools(tools: ToolUseBlock[]): Promise<void> {
    const platform = this.opts.platformInfo?.platform || ''
    await Promise.all(tools.map(async (t) => {
      // Reads fan out concurrently — every tool here is genuinely executing,
      // so all enter 'running' at once (dispatch no longer blanket-marks; the
      // other executors carry their own entry mark).
      t.status = 'running'; this.notify()
      try {
        // ── office_inspect: a workspace tool living on the read tier ──
        // (H10: READ_TIER_TOOLS routes it HERE; without this branch it fell
        // through to the shell command builder below and died as
        // "Unknown tool", or worse, ran as a shell command after approval.)
        if (t.name === 'office_inspect') {
          await this.execWorkspaceTool(t)
          return
        }
        // ── office_read: the edit tools' read sibling, same tier ──
        if (t.name === 'office_read') {
          await this.execWorkspaceTool(t)
          return
        }
        // ── office_search: coordinate-anchored content search, same tier ──
        if (t.name === 'office_search') {
          await this.execWorkspaceTool(t)
          return
        }
        // ── ocr: bundled offline image text recognition ────────────────
        // read 的 CONVERTIBLE_EXTS 里没有任何图片扩展名，图片走 read 会落到
        // shell `cat` 吐出二进制乱码；这条分支才是模型拿到图片文字的唯一入口。
        // 主进程侧（svcOcrImage→recognizeImage）负责校验：路径门、是否图片、
        // 体积、模型是否就位、crop 钳制。结果拼装在 ocr-result-format.ts（纯
        // 函数、可单测）：头部带原始→解码→det 的尺寸链（内部缩放可见）与生效
        // 裁剪区，include_layout 附每行 bbox（表格/版面任务）。
        if (t.name === 'ocr') {
          // 参数白名单（conv_20261116210413 第二轮实测：静默忽略未知参数让模型
          // 无法区分「功能不存在」与「参数名猜错」，成了验证一切更新的阻塞项
          // ——报错并列出支持参数，模型一次调用就能自纠）。加新参数必须进这个
          // 集合，接线测试（tests/ocr-layout.test.ts）钉它。
          const OCR_PARAM_KEYS = new Set(['file_path', 'files', 'include_layout', 'include_dropped', 'crop', 'det_limit', 'tile'])
          const unknown = Object.keys(t.input ?? {}).filter(k => !OCR_PARAM_KEYS.has(k))
          if (unknown.length > 0) {
            throw new Error(`ocr 不认识参数: ${unknown.join(', ')} —— 支持的参数: file_path / files / include_layout / include_dropped / crop / det_limit / tile`)
          }
          const raw = String(t.input?.file_path || '')
          const rawFiles = Array.isArray(t.input?.files)
            ? (t.input.files as unknown[]).map(p => String(p ?? '').trim()).filter(Boolean)
            : []
          if (!raw && rawFiles.length === 0) throw new Error('file_path is required (or files: up to 10 image paths)')
          if (raw && rawFiles.length > 0) throw new Error('file_path 与 files 二选一，不要同时给')
          if (rawFiles.length > 10) throw new Error(`files 一次最多 10 张，收到 ${rawFiles.length} 张——分多次调用`)
          // 值形态守卫（review_20261117 中1）：白名单治了「键猜错静默忽略」，这里
          // 治「值形态错静默忽略」——crop: "0,0,100,100" 字符串形态 typeof 不是
          // object、det_limit: "1280" 不是 number，双双落空 → 整图照跑/默认 960，
          // 模型以为旋钮拧了，拿全图 bbox 核对进死循环。形态错在 executor 层报错
          // 并列出期望形态（与白名单同待遇）；缺键的 NaN 与数值范围仍透传主进程
          // （ocr.ts 的可读报错指路，不在这层复制范围规则——数组形态传下去就能
          // 拿到那份报错）。字符串数字（"1280"/"10"）经 Number() 收编，不拒。
          const ocrOpts: { crop?: { x0: number; y0: number; x1: number; y1: number }; detLimit?: number; tile?: boolean } = {}
          if (t.input?.crop != null) {
            if (typeof t.input.crop !== 'object' || Array.isArray(t.input.crop)) {
              throw new Error(
                `crop 必须是对象 { x0, y0, x1, y1 }（四个数字，全图像素坐标）——收到的是 ${
                  Array.isArray(t.input.crop)
                    ? '数组'
                    : typeof t.input.crop === 'string'
                      ? `字符串 "${t.input.crop}"`
                      : typeof t.input.crop
                }`
              )
            }
            const c = t.input.crop as { x0?: unknown; y0?: unknown; x1?: unknown; y1?: unknown }
            ocrOpts.crop = {
              x0: Number(c.x0), y0: Number(c.y0),
              x1: Number(c.x1), y1: Number(c.y1),
            }
          }
          if (t.input?.det_limit != null) {
            const detLimitN = Number(t.input.det_limit)
            if (!Number.isFinite(detLimitN)) {
              throw new Error(`det_limit 必须是数字（det 阶段长边像素上限，默认 960）——收到的是 ${JSON.stringify(t.input.det_limit)}`)
            }
            ocrOpts.detLimit = detLimitN
          }
          // tile：竖长截图分带 1:1 检测（conv_20261116210413 round5——同一字在
          // 整图 0.34x 的 12px 与裁剪 1:1 的 36px 下稳定读成两个结果，det_limit
          // 上限 2000 也够不到 1320 宽图的 1:1）。布尔形态守卫同上：字符串
          // "true" 收编，其余形态报错。与 crop 互斥（分带覆盖全图）。
          if (t.input?.tile != null) {
            const tileV = t.input.tile
            if (tileV === true || tileV === 'true') ocrOpts.tile = true
            else if (tileV === false || tileV === 'false') { /* 显式 false = 不分带 */ }
            else {
              throw new Error(`tile 必须是布尔值 true/false（竖长截图分带 1:1 检测）——收到的是 ${JSON.stringify(tileV)}`)
            }
          }
          if (ocrOpts.tile === true && ocrOpts.crop) {
            throw new Error('ocr 的 tile 与 crop 二选一——tile 分带覆盖全图，复核某个区域请单独发一次 crop 调用')
          }
          const includeLayout = t.input?.include_layout === true
          const includeDropped = t.input?.include_dropped === true

          // 单文件：形状与历史一致（无分节头）
          if (raw) {
            const filePath = this.resolveWorkspacePath(raw)
            const result = await getHost().ocrImage(filePath, ocrOpts)
            t.status = 'completed'; t.exitCode = 0
            t.output = result.text
            this.addToolResult(
              t.id,
              formatOcrResult(result, { filePath, includeLayout, includeDropped }),
              false,
              undefined,
              MAX_READ_RESULT_TOKENS
            )
            return
          }

          // 批量：逐文件识别（主进程串行闸本来就一次一张），单文件失败不拖垮其余
          const paths = rawFiles.map(p => this.resolveWorkspacePath(p))
          const sections: string[] = []
          const texts: string[] = []
          for (const [i, p] of paths.entries()) {
            try {
              const r = await getHost().ocrImage(p, ocrOpts)
              texts.push(r.text)
              sections.push(`=== File ${i + 1}/${paths.length}: ${p} ===\n` + formatOcrResult(r, { filePath: p, includeLayout, includeDropped }))
            } catch (err) {
              sections.push(`=== File ${i + 1}/${paths.length}: ${p} ===\n[FAILED] ${err instanceof Error ? err.message : String(err)}`)
            }
          }
          t.status = 'completed'; t.exitCode = 0
          t.output = texts.join('\n\n')
          this.addToolResult(t.id, sections.join('\n\n'), false, undefined, MAX_READ_RESULT_TOKENS)
          return
        }
        // ── `read` tool: metadata header + content ────────────────────
        if (t.name === 'read') {
          // 相对路径挂 workspace、~ 原样（audit 2026-10-10 #6）：stat/markitdown
          // 走主进程的 workspace 坐标，shell 曾按 $HOME 解析同一相对路径——两套
          // 坐标让文本文件读取必败而元数据头还显示 stat 成功。
          const filePath = this.resolveWorkspacePath(String(t.input?.file_path || ''))
          const offset = Number(t.input?.offset) || 1
          // read rides a dedicated budget (MAX_READ_RESULT_TOKENS) instead of
          // the 4K default, so still bound its page size here: the LLM's
          // limit (or the 200-line default) never exceeds 500 lines per call.
          const limit = Math.min(Number(t.input?.limit) || READ_DEFAULT_LINE_LIMIT, READ_MAX_LINE_LIMIT)
          const ext = filePath.slice(filePath.lastIndexOf('.')).toLowerCase()

          let content: string
          let totalLines = 0

          // markitdown path for binary document formats (cached in tmp/read-cache)
          if (ToolExecutor.CONVERTIBLE_EXTS.has(ext)) {
            // 只有这条臂还要独立 stat：转换结果不带 size/mtime，而元数据头与
            // read-before-write 台账都用它们。文本臂的 stat 已并入 readFilePage
            // 的返回值（2026-12-01，省一跳 IPC + 一次 stat）。
            const stat = await getHost().getFileStat(filePath)
            const fileSize = stat?.size
            const result = await getHost().convertFileToMarkdown(filePath)
            if (result !== null) {
              const lines = splitReadLines(result.content)
              totalLines = lines.length
              // `content` stays RAW: it is what the header measures. The
              // numbered form is presentation and rides t.output to the pane.
              const pageLines = lines.slice(offset - 1, offset - 1 + limit)
              content = pageLines.join('\n')
              const readNo = this.noteFileRead(filePath)
              t.status = 'completed'; t.exitCode = 0; t.output = numberReadLines(content, offset)
              // Convertible formats record too — deliberately. They can never
              // be edited by text write/edit (main-side officeBinaryReject),
              // but WITHOUT an entry the gate would loop the model on "read it
              // first" ↔ read(convert) ↔ edit: with one, the call sails past
              // this gate to the service's accurate 「用 office_edit」 message.
              const ranges: ReadRange[] = pageLines.length > 0
                ? [{ start: offset, end: totalLines > 0 ? Math.min(offset + pageLines.length - 1, totalLines) : offset + pageLines.length - 1 }]
                : []
              this.readFilePaths.set(filePath, buildReadLedgerEntry({
                previous: this.readFilePaths.get(filePath),
                mtime: stat?.mtime ?? '', size: stat?.size ?? 0,
                totalLines, ranges, offset,
              }))
              const note = result.cachePath
                ? `Content converted from original file to markdown. Full conversion saved at: ${result.cachePath}${result.hit ? ' (cached)' : ''}`
                : 'Content converted from original file to markdown.'
              this.addToolResult(t.id, this.formatReadOutput(
                filePath, fileSize, totalLines, offset, limit, content, note, readNo,
              ), false, undefined, MAX_READ_RESULT_TOKENS)
              return
            }
            // markitdown failed, fall through to shell
          }

          // Legacy Office formats (.doc/.ppt) are not convertible — refuse with guidance
          // instead of falling through to `cat` which outputs garbled binary.
          if (ext === '.doc' || ext === '.ppt') {
            const fmt = ext === '.doc' ? 'Word' : 'PowerPoint'
            this.addToolResult(t.id,
              `「${ext}」是旧版 ${fmt} 格式，无法直接读取。请先在 Office/WPS 中另存为 .docx/.pptx，再用 office_edit 编辑或 read 查看。`,
              true, undefined, MAX_READ_RESULT_TOKENS)
            return
          }

          // Images have no extractor either — the shell fallback would `cat`
          // binary garbage into the transcript (conv_20261116210413 反思 #7).
          // Refuse HERE and point at ocr, so the model never burns a round on
          // a garbage read. Mirrors ocr-extractor's IMAGE_EXTENSIONS — keep
          // the two lists in sync (the wiring test below pins both).
          if (ToolExecutor.OCR_IMAGE_EXTS.has(ext)) {
            this.addToolResult(t.id,
              `「${ext}」是图片，read 对图片没有提取器（落到 shell cat 会输出二进制乱码）。用 ocr 工具识别文字；表格/版面类任务加 include_layout: true 拿每行坐标。`,
              true, undefined, MAX_READ_RESULT_TOKENS)
            return
          }

          // hex-dump arm (binary:true) stays on the shell — 低频，documented
          // scope cut of the 2026-11-29 de-shell wave; the TEXT path below is
          // the native paged read.
          if (t.input?.binary === true) {
            const cmd = buildCommandFromSkillInput(t.name, { ...t.input, file_path: filePath, limit }, platform, this.opts.platformInfo?.ripgrepPath)
            const cwd = String(t.input?.cwd || '')
            const timeoutMs = t.input.timeout != null ? Number(t.input.timeout) * 1000 : undefined
            const result = await getHost().execCommandSync(cmd, cwd || undefined, timeoutMs)
            t.status = 'completed'; t.exitCode = result.code
            t.output = result.output
            this.addToolResult(t.id, result.output || `Command failed (exit: ${result.code})`, result.code !== 0 && !result.output, undefined, MAX_READ_RESULT_TOKENS)
            return
          }

          // Native paged read（2026-11-29 去 shell 化）：主进程 fs 流式扫描，
          // 一次调用带回 content + totalLines 交付真相（旧 tail|head + wc -l
          // 双 spawn 退役）；pattern 模式（固定串跳读）回合并区间，大文件不再
          // 一页页翻找。NUL 二进制由服务侧诚实拒绝（不再灌乱码进转录）。
          const patternInput = typeof t.input?.pattern === 'string' && t.input.pattern.length > 0 ? t.input.pattern : undefined
          const page = await getHost().readFilePage({
            filePath,
            offset,
            limit,
            pattern: patternInput,
            context: t.input?.context != null ? Number(t.input.context) : undefined,
          })
          if (!page.ok) {
            const msg = `Error: ${page.error || 'read failed'}`
            t.status = 'completed'; t.exitCode = 1; t.output = msg
            this.addToolResult(t.id, msg, true, undefined, MAX_READ_RESULT_TOKENS)
            return
          }
          // 台账（read-before-write 门的主入口）：按行区间累计覆盖。连续分页
          // 读满整文件即解除 partial（>1000 行文件不再永远卡在「只读过一部分」）；
          // pattern 摘要按匹配段记区间但保持 partial（不授权整文件覆盖），edit 则
          // 可对落在已读区间内的唯一 old_str 放行（checkPartialEdit）。size/mtime
          // 取自本次页读自己的 stat（2026-12-01：不再多跑 getFileStat）。
          const readNo = this.noteFileRead(filePath)
          const totalLinesForLedger = page.totalLines ?? 0
          let readRanges: ReadRange[] = []
          if (patternInput) {
            readRanges = (page.segments ?? [])
              .filter((seg) => Array.isArray(seg.lines) && seg.lines.length > 0)
              .map((seg) => ({
                start: seg.start,
                end: totalLinesForLedger > 0 ? Math.min(seg.start + seg.lines.length - 1, totalLinesForLedger) : seg.start + seg.lines.length - 1,
              }))
          } else if (page.content) {
            const deliveredLines = splitReadLines(page.content).length
            if (deliveredLines > 0) {
              readRanges = [{
                start: offset,
                end: totalLinesForLedger > 0 ? Math.min(offset + deliveredLines - 1, totalLinesForLedger) : offset + deliveredLines - 1,
              }]
            }
          }
          this.readFilePaths.set(filePath, buildReadLedgerEntry({
            previous: this.readFilePaths.get(filePath),
            mtime: page.mtime ?? '', size: page.size ?? 0,
            totalLines: totalLinesForLedger,
            ranges: readRanges,
            forcePartial: Boolean(patternInput),
            offset,
          }))
          if (patternInput) {
            const segs = page.segments ?? []
            const body = segs.map((s) => numberReadLines(s.lines.join('\n'), s.start)).join('\n\n')
            const headNote = `Range: ${page.matchCount ?? 0} match${(page.matchCount ?? 0) === 1 ? '' : 'es'} in ${segs.length} region${segs.length === 1 ? '' : 's'} (fixed-string, case-insensitive)`
            const lines: string[] = [
              '--- File Metadata ---',
              `  Path: ${filePath}`,
              `  Size: ${page.size === undefined ? '?' : `${page.size} B`}${page.totalLines ? ` (${page.totalLines} lines)` : ''}`,
              `  ${headNote}`,
              `  Numbering: each content line is prefixed with its absolute line number ("N\\t", cat -n style) — a coordinate for referencing (e.g. "edit around line 350"), NOT part of the file. Strip the prefixes when passing text to edit old_str/new_str or write.`,
            ]
            if (page.truncated) lines.push(`  Note: scan stopped at the ${limit}-line delivery cap — matches beyond it are not shown; raise limit or narrow the pattern.`)
            lines.push('--- End File Metadata ---', '', body)
            // Same position fact as the paged arm: this is a partial window.
            if ((page.totalLines ?? 0) > 0 && segs.length > 0) {
              const segStart = Math.min(...segs.map((s) => s.start))
              const segEnd = Math.max(...segs.map((s) => s.start + s.lines.length - 1))
              lines.push('', `…[position: lines ${segStart}-${segEnd} of ${page.totalLines} · read #${readNo} of this file this session]`)
            }
            const text = lines.join('\n')
            t.status = 'completed'; t.exitCode = 0; t.output = body
            this.addToolResult(t.id, text, false, undefined, MAX_READ_RESULT_TOKENS)
            return
          }
          content = page.content ?? ''
          totalLines = page.totalLines ?? 0

          // `content` stays RAW — formatReadOutput measures these bytes and
          // applies numbering itself; t.output carries the numbered form.
          t.status = 'completed'; t.exitCode = 0
          t.output = numberReadLines(content, offset)
          this.addToolResult(t.id, this.formatReadOutput(filePath, page.size, totalLines, offset, limit, content, undefined, readNo), false, undefined, MAX_READ_RESULT_TOKENS)
          return
        }

        // ── git read-only tools: execFile, no shell ───────────────────
        if (t.name === 'git_status' || t.name === 'git_diff' || t.name === 'git_log' || t.name === 'git_worktree_list') {
          await this.execGitTool(t)
          return
        }

        // ── search / find（2026-11-29 去 shell 化）：固定 argv 服务直连 ──
        // search_dir 缺省回 workspace、相对挂 workspace（audit 2026-10-10 #5
        // 语义原样，withDefaultSearchDir 是同一助手）。审批/白名单侧的命令重
        // 建永远见不到 read 档工具，不需要镜像这份默认值。
        if (t.name === 'search') {
          const raw = (t.input || {}) as Record<string, unknown>
          const dir = String(withDefaultSearchDir({ search_dir: String(raw.search_dir ?? '') }, this.opts.workspaceDir).search_dir)
          // schema 的 include/exclude 是逗号分隔 glob 串；context 0-5 钳制与
          // 未知 output_mode 回 content 的 fail-closed 语义沿用 command-builder
          // 的归一（2026-10-28 的「schema 承诺必须被真读」不变）。
          const splitGlobs = (v: unknown): string[] | undefined =>
            typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined
          const mode = raw.output_mode === 'files_with_matches' || raw.output_mode === 'count' ? (raw.output_mode as 'files_with_matches' | 'count') : 'content'
          const ctx = mode === 'content' && Number.isFinite(Number(raw.context))
            ? Math.min(SEARCH_CONTEXT_MAX, Math.max(0, Math.floor(Number(raw.context))))
            : 0
          const r = await getHost().searchWorkspace({
            query: String(raw.query ?? ''),
            dir,
            regex: true, // schema 一直承诺 regex（旧 shell 路径裸喂 rg 即正则）；非法正则由服务诚实报错
            include: splitGlobs(raw.include),
            exclude: splitGlobs(raw.exclude),
            context: ctx > 0 ? ctx : undefined,
            outputMode: mode,
            maxResults: SEARCH_RESULT_CAP,
          })
          t.status = 'completed'
          if (!r.ok) {
            const msg = `Error: ${r.error || 'search failed'}`
            t.exitCode = 2; t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          t.exitCode = 0
          const rows = r.lines ?? []
          // 空输出是「无匹配」不是错误（audit 2026-10-10 #4 原样）；帽截断从
          // 旧 head -100 的静默改为一句诚实说明。
          const notes: string[] = []
          if (rows.length === 0) notes.push('No matches found.')
          if (r.truncated) notes.push(`[truncated at ${SEARCH_RESULT_CAP} lines — narrow the query or add include/exclude globs to see more]`)
          const text = rows.length > 0 ? rows.join('\n') + (notes.length > 0 ? `\n\n${notes.join(' ')}` : '') : notes.join(' ')
          t.output = text
          // PLAN-ui-surfaces: content-mode hits ride the declarative card
          // mirror (shared/ui-surface) — display-only, never on the LLM wire;
          // the plain text result stays the model-facing source of truth.
          const surface = mode === 'content' && rows.length > 0
            ? buildSearchSurface({
                toolUseId: t.id,
                query: String(raw.query ?? ''),
                lines: rows,
                note: r.truncated ? tCurrent('uiSurface.truncatedCallout', { count: rows.length }) : undefined,
                labels: {
                  file: tCurrent('uiSurface.columnFile'),
                  line: tCurrent('uiSurface.columnLine'),
                  snippet: tCurrent('uiSurface.columnSnippet'),
                },
              })
            : null
          this.addToolResult(t.id, text, false, undefined, undefined, surface?.descriptor)
          return
        }
        if (t.name === 'find') {
          const raw = (t.input || {}) as Record<string, unknown>
          const dir = String(withDefaultSearchDir({ search_dir: String(raw.search_dir ?? '') }, this.opts.workspaceDir).search_dir)
          const r = await getHost().findFiles({
            dir,
            pattern: typeof raw.pattern === 'string' && raw.pattern.trim() ? raw.pattern : undefined,
            maxDepth: raw.max_depth != null && Number.isFinite(Number(raw.max_depth)) ? Number(raw.max_depth) : undefined,
            type: raw.type === 'f' || raw.type === 'd' ? (raw.type as 'f' | 'd') : undefined,
            maxResults: SEARCH_RESULT_CAP,
          })
          t.status = 'completed'
          if (!r.ok) {
            const msg = `Error: ${r.error || 'find failed'}`
            t.exitCode = 2; t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          t.exitCode = 0
          const paths = r.paths ?? []
          const text = paths.length > 0
            ? paths.join('\n') + (r.truncated ? `\n\n[truncated at ${SEARCH_RESULT_CAP} results — narrower pattern, lower max_depth or a type filter will return the rest]` : '')
            : 'No files matched.'
          t.output = text
          this.addToolResult(t.id, text, false)
          return
        }

        // ── code_index：符号图查询（2026-12-31 第二刀；2027-01-01 第七刀加
        // references 与 container/include/exclude/unique 范围参数；第八刀加
        // impact 多级 BFS 与 explore 一次给源码+路径）────────────────────────
        // callers/callees/hierarchy/impact 走主进程 code-index 服务的边表（语法级、
        // 名字级语义——手册已教模型「read 验证后再依赖」）；references 走
        // findReferences（TS 系语义层精确）；explore 给逐字源码+调用路径+依赖面
        // （走 read 同档 token 预算）。行同时上声明式卡片（addToolResult 的 ui
        // 镜像），纯文本仍是模型侧真相源。
        if (t.name === 'code_index') {
          const raw = (t.input || {}) as Record<string, unknown>
          const symbol = String(raw.symbol ?? '').trim()
          const ws = this.opts.workspaceDir
          t.status = 'completed'
          // 非法 action 报错而不是静默当 callers——`callee` 这类拼写错误原本会
          // 返回**反方向**的结果且无任何提示。
          const action =
            raw.action === 'callers' || raw.action === 'callees' || raw.action === 'hierarchy' ||
            raw.action === 'references' || raw.action === 'impact' || raw.action === 'explore' ||
            raw.action === 'modules'
              ? raw.action
              : null
          if (!action) {
            const msg = `Error: code_index \`action\` must be one of callers | callees | hierarchy | references | impact | explore | modules (got ${JSON.stringify(raw.action ?? null)})`
            t.exitCode = 2; t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          if (!ws || (action !== 'modules' && !symbol)) {
            const msg = !ws
              ? 'Error: code_index requires a workspace (no workspace dir on this session)'
              : `Error: code_index requires a \`symbol\` (got empty symbol: ${JSON.stringify(raw.symbol ?? null)})`
            t.exitCode = 2; t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          const strOpt = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
          const container = strOpt(raw.container)
          const groupBy = raw.group_by === 'file' || raw.group_by === 'dir' || raw.group_by === 'module' ? raw.group_by : undefined
          const graphInput: CodeGraphInput = {
            action,
            symbol,
            ...(container ? { container } : {}),
            ...(strOpt(raw.include) ? { include: strOpt(raw.include) } : {}),
            ...(strOpt(raw.exclude) ? { exclude: strOpt(raw.exclude) } : {}),
            ...(action === 'callees' && raw.unique === true ? { unique: true } : {}),
            ...(action === 'impact' && typeof raw.depth === 'number' && Number.isFinite(raw.depth) ? { depth: raw.depth } : {}),
            ...(raw.tests === false ? { tests: false } : {}),
            ...(action === 'explore' && raw.include_source === false ? { include_source: false } : {}),
            ...(action === 'explore' && raw.brief === true ? { brief: true } : {}),
            ...(groupBy ? { group_by: groupBy } : {}),
          }
          // Multi-workspace: query every project workspace and merge the rows
          // (paths are absolute, so rows from different roots never collide).
          // Single-root sessions keep the one-call path unchanged.
          const graphRoots = [ws, ...(this.opts.workspaceDirs ?? [])].filter(
            (dir, i, arr): dir is string => typeof dir === 'string' && dir.length > 0 && arr.indexOf(dir) === i,
          )
          const parts = graphRoots.length <= 1
            ? [await getHost().codeIndexGraph(ws, graphInput)]
            : await Promise.all(graphRoots.map((root) => getHost().codeIndexGraph(root, graphInput)))
          const failure = parts.find((part) => part.error)
          const okParts = parts.filter((part) => !part.error)
          const anyScanning = parts.some((part) => part.indexState === 'scanning')
          const anyError = parts.some((part) => part.indexState === 'error')
          const groupMap = new Map<string, CodeGraphGroup>()
          for (const g of okParts.flatMap((part) => part.groups ?? [])) {
            const cur = groupMap.get(g.key)
            if (cur) {
              cur.count += g.count
              cur.files += g.files
              cur.unresolved += g.unresolved
            } else {
              groupMap.set(g.key, { ...g })
            }
          }
          const groups = [...groupMap.values()].sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
          const modules = okParts.flatMap((part) => part.modules ?? [])
          const r = {
            action,
            symbol,
            total: okParts.reduce((n, part) => n + part.total, 0),
            rows: okParts.flatMap((part) => part.rows),
            unresolved: okParts.reduce((n, part) => n + (part.unresolved ?? 0), 0),
            ambiguous: okParts.flatMap((part) => part.ambiguous ?? []),
            explores: okParts.map((part) => part.explore).filter((e): e is NonNullable<typeof e> => !!e),
            groups,
            groupBy: groupBy && okParts.some((part) => part.groupBy) ? groupBy : undefined,
            modules,
            // 主进程给模型的提示（歧义候选 / 空结果原因 / 语法层标注）原样附上
            notes: okParts.flatMap((part) => (part.note ? [part.note] : [])),
            indexState: anyScanning
              ? 'scanning' as const
              : anyError
                ? 'error' as const
                : parts.some((part) => part.indexState === 'ready')
                  ? 'ready' as const
                  : 'idle' as const,
            truncated: parts.some((part) => part.truncated) || undefined,
            error: failure?.error,
          }
          t.exitCode = r.error ? 2 : 0
          if (r.error) {
            const msg = `Error: ${r.error}`
            t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          // modules：Maven pom.xml / Gradle build.gradle* 模块与内部依赖图（2027-01-02
          // Netty 反馈刀）。文本给模型，表格卡给用户。
          if (action === 'modules') {
            const out: string[] = [`modules (${r.modules.length}):`]
            for (const m of r.modules) {
              const ext = m.artifactId ? `\t[${m.artifactId}]` : ''
              const deps = m.dependsOn.length > 0 ? `\tdepends on: ${m.dependsOn.join(', ')}` : '\tdepends on: (none)'
              out.push(`${m.kind}\t${m.key}\t${m.manifest}${ext}${deps}`)
            }
            if (r.modules.length === 0) out.push('', 'No Maven pom.xml or Gradle build.gradle* modules found.')
            const moduleNotes = [...r.notes]
            if (anyScanning && !moduleNotes.some((n) => n.includes('index still building'))) {
              moduleNotes.push('[workspace index still building — module graph is read from build manifests directly]')
            }
            if (moduleNotes.length > 0) out.push('', ...moduleNotes)
            const text = out.join('\n')
            t.output = text
            const surface = buildModulesSurface({
              toolUseId: t.id,
              modules: r.modules,
              note: moduleNotes.length > 0 ? moduleNotes.join('\n') : undefined,
              labels: {
                module: tCurrent('uiSurface.columnModule'),
                kind: tCurrent('uiSurface.columnKind'),
                manifest: tCurrent('uiSurface.columnManifest'),
                artifact: tCurrent('uiSurface.columnArtifact'),
                dependsOn: tCurrent('uiSurface.columnDependsOn'),
              },
            })
            this.addToolResult(t.id, text, false, undefined, undefined, surface?.descriptor)
            return
          }
          // explore：源码块（N<tab>line，与 read 同形）+ 符号间调用路径 + 依赖面。
          // 默认源码模式不是表格（保留文本/代码块）；摘要模式与多符号候选组上表格卡。
          // token 预算走 read 同档（30K）。
          if (action === 'explore') {
            const files = r.explores.flatMap((e) => e.files)
            const links = r.explores.flatMap((e) => e.links)
            const dependents = r.explores.flatMap((e) => e.dependents)
            const summarySymbols = r.explores.flatMap((e) => e.symbols ?? [])
            const exploreGroups = r.explores.flatMap((e) => e.groups ?? [])
            // 返回的逐字源码块与 read 同形：先登记已读区间（编辑门据此放行
            // 块内唯一 old_str；整文件覆盖才授权 overwrite / multi）。
            await this.noteExploreReads(files)
            const brief = raw.brief === true
            const summarySuffix = brief
              ? ' [brief mode: one location per name, no source]'
              : raw.include_source === false
                ? ' [summary mode: include_source=false]'
                : ''
            const out: string[] = [
              exploreGroups.length > 0
                ? `explore \`${symbol}\` — ${exploreGroups.length} name group(s)${summarySuffix}:`
                : `explore \`${symbol}\` — ${files.length} file(s), ${r.total} symbol(s)${summarySuffix}:`,
            ]
            if (exploreGroups.length > 0) {
              for (const g of exploreGroups) {
                if (brief) {
                  const s = g.candidates[0]
                  if (!s) {
                    out.push(`${g.query}\t(no rows yet${anyScanning ? ' — index rebuilding; retry in ~5s' : ''})`)
                  } else {
                    const more = g.total > 1 ? `\t(+${g.total - 1} more)` : ''
                    out.push(
                      `${g.query}\t${s.kind} ${s.name}${s.containerName ? ` (${s.containerName})` : ''}\t${s.path}:${s.line}${more}`,
                    )
                  }
                  continue
                }
                out.push('', `## ${g.query} (${g.total} candidate(s))`)
                if (g.candidates.length === 0) {
                  out.push(
                    anyScanning
                      ? '⏳ index rebuilding — no candidate rows yet (index not ready; retry in ~5s)'
                      : 'no indexed declaration with this exact name',
                  )
                } else {
                  for (const s of g.candidates) {
                    out.push(
                      `${s.kind}\t${s.name}${s.containerName ? ` (${s.containerName})` : ''}\t${s.path}:${s.line}${s.signature ? `\t${s.signature}` : ''}`,
                    )
                  }
                }
              }
            } else if (summarySymbols.length > 0) {
              out.push('')
              for (const s of summarySymbols) {
                out.push(
                  brief
                    ? `${s.kind}\t${s.name}${s.containerName ? ` (${s.containerName})` : ''}\t${s.path}:${s.line}`
                    : `${s.kind}\t${s.name}${s.containerName ? ` (${s.containerName})` : ''}\t${s.path}:${s.line}${s.signature ? `\t${s.signature}` : ''}`,
                )
              }
            } else {
              for (const f of files) {
                for (const b of f.blocks) {
                  out.push('', `── ${f.path}:${b.startLine}-${b.endLine}  [${f.symbols.join(', ')}]`)
                  const srcLines = b.text.split('\n')
                  for (let i = 0; i < srcLines.length; i++) out.push(`${b.startLine + i}\t${srcLines[i]}`)
                }
              }
            }
            if (links.length > 0) {
              out.push('', 'Links among shown symbols:')
              for (const l of links) {
                out.push(
                  `${l.relation}\t${l.from}${l.fromContainer ? ` (${l.fromContainer})` : ''} -> ${l.to}\t${l.fromPath}:${l.fromLine}${l.resolved ? '' : ' (unresolved candidate)'}`,
                )
              }
            }
            if (dependents.length > 0) {
              out.push('', 'Dependents:')
              for (const d of dependents) {
                out.push(`${d.name}: ${d.count} caller(s)${d.callers.length > 0 ? ` — ${d.callers.join(', ')}` : ''}`)
              }
            }
            if (files.length === 0 && exploreGroups.length === 0) {
              out.push(
                '',
                anyScanning
                  ? '⏳ index rebuilding — no indexed source matched yet (index not ready; retry in ~5s)'
                  : 'No indexed source matched — try symbol or file names from the question.',
              )
            }
            const exploreNotes = [...r.notes]
            if (anyScanning && !exploreNotes.some((n) => n.includes('index still building'))) {
              exploreNotes.push('[⏳ index rebuilding — results may be partial and zero rows now are NOT evidence of absence; retry in ~5s or fall back to search]')
            }
            if (anyError) exploreNotes.push('[workspace index failed to build — rows may be missing entirely; fall back to search]')
            if (exploreNotes.length > 0) out.push('', ...exploreNotes)
            const text = out.join('\n')
            t.output = text
            const exploreRowCount = exploreGroups.length > 0
              ? exploreGroups.reduce((n, g) => n + Math.max(1, g.candidates.length), 0)
              : summarySymbols.length
            const surface = exploreGroups.length > 0 || summarySymbols.length > 0
              ? buildExploreSummarySurface({
                  toolUseId: t.id,
                  symbol,
                  ...(exploreGroups.length > 0 ? { groups: exploreGroups } : { symbols: summarySymbols }),
                  note: r.truncated
                    ? tCurrent('uiSurface.compactTruncatedCallout', { count: exploreRowCount })
                    : undefined,
                  labels: {
                    query: tCurrent('uiSurface.columnQuery'),
                    symbol: tCurrent('uiSurface.columnSymbol'),
                    kind: tCurrent('uiSurface.columnKind'),
                    file: tCurrent('uiSurface.columnFile'),
                    line: tCurrent('uiSurface.columnLine'),
                    signature: tCurrent('uiSurface.columnSignature'),
                    noMatch: tCurrent('uiSurface.noMatch'),
                  },
                })
              : null
            this.addToolResult(t.id, text, false, undefined, MAX_READ_RESULT_TOKENS, surface?.descriptor)
            return
          }
          // 解析到的边带回目标声明位置（第四刀：跨文件连接）；未解析保持名字级、
          // 不加箭头（不假装确定）。unique 折叠行带 ×次数；impact 行带层级 dN。
          const fmtGraphRow = (row: CodeGraphRow): string => {
            const target = row.resolved && row.targetPath ? ` -> ${row.targetPath}:${row.targetLine ?? 0}` : ''
            const times = (row.count ?? 1) > 1 ? ` ×${row.count}` : ''
            const depthTag = row.depth != null ? `d${row.depth} ` : ''
            return `${depthTag}${row.relation}\t${row.name}${row.containerName ? ` (${row.containerName})` : ''}\t${row.kind}\t${row.path}:${row.line}${times}${target}`
          }
          const grouped = !!(r.groupBy && r.groups)
          const lines = grouped
            ? r.groups.map((g) => {
                const unres = g.unresolved > 0 ? `\t${g.unresolved} unresolved` : ''
                return `${g.count}\t${g.key}\t${g.files} file(s)${unres}\tfirst: ${g.sample}`
              })
            : r.rows.map(fmtGraphRow)
          // references 的同名声明歧义：候选清单直接列出来（模型据此带 container 重问）
          if (r.ambiguous.length > 0) {
            lines.push(...r.ambiguous.map((d) => `declaration\t${symbol}${d.containerName ? ` (${d.containerName})` : ''}\t${d.kind}\t${d.path}:${d.line}`))
          }
          const notes: string[] = [...r.notes]
          const rebuildingEmpty = anyScanning && lines.length === 0 && r.ambiguous.length === 0
          // 重建期零行不是终局结论：不写「No … found」也不给「删之前确认」推理提示
          if (lines.length === 0 && !anyScanning) notes.push(`No ${action} found for \`${symbol}\`${container ? ` in \`${container}\`` : ''} in the index.`)
          // 空结果的覆盖边界：模型「没人调用 → 可以删」的推理链在这里最容易断
          if (lines.length === 0 && !anyScanning && (action === 'callers' || action === 'callees')) {
            notes.push(
              'Edge coverage: call expressions (and, for TS/JS, resolved callbacks, JSX props/renders) — calls at module top level and plain value passes outside those slots are not listed; try `references` or `search` before concluding nothing uses it.',
            )
          }
          if (r.unresolved > 0 && !r.notes.some((n) => n.includes('unverified') || n.includes('name-level candidates')) && action !== 'references') {
            notes.push(`${r.unresolved} of ${r.total} rows are name-level candidates without a bound target (no \`-> target\`) — verify with \`read\``)
          }
          if (anyScanning && !notes.some((n) => n.includes('index still building'))) {
            notes.push('[⏳ index rebuilding — results may be partial and zero rows now are NOT evidence of absence; retry in ~5s or fall back to search]')
          }
          // error 状态下「No … found」与真阴性不可分辨——必须单独说
          if (anyError) notes.push('[workspace index failed to build — rows may be missing entirely; fall back to search]')
          if (r.truncated) notes.push('[truncated at the row cap — narrow with include/exclude globs, a container qualifier, or a more specific symbol]')
          const header = rebuildingEmpty
            ? `⏳ index rebuilding — ${action} of \`${symbol}${container ? ` (in ${container})` : ''}\` has no rows yet (index not ready; not evidence of absence, retry in ~5s)`
            : grouped
              ? `${action} of \`${symbol}${container ? ` (in ${container})` : ''}\` grouped by ${r.groupBy} (${r.total} rows in ${r.groups.length} bucket(s)):`
              : `${action} of \`${symbol}${container ? ` (in ${container})` : ''}\` (${r.total}):`
          const text = [header, ...lines, ...(notes.length > 0 ? ['', ...notes] : [])].join('\n')
          t.output = text
          const surface = grouped
            ? r.groups.length > 0
              ? buildGraphGroupsSurface({
                  toolUseId: t.id,
                  symbol,
                  rows: r.groups,
                  note: r.truncated
                    ? tCurrent('uiSurface.compactTruncatedCallout', { count: r.groups.length })
                    : r.unresolved > 0
                      ? tCurrent('uiSurface.graphUnverifiedCallout', { count: r.unresolved })
                      : undefined,
                  labels: {
                    group: tCurrent('uiSurface.columnGroup'),
                    count: tCurrent('uiSurface.columnCount'),
                    files: tCurrent('uiSurface.columnFiles'),
                    unresolved: tCurrent('uiSurface.columnUnresolved'),
                    sample: tCurrent('uiSurface.columnSample'),
                  },
                })
              : null
            : lines.length > 0
              ? buildGraphSurface({
                  toolUseId: t.id,
                  action,
                  symbol,
                  rows: [
                    ...r.rows.map((row) => ({
                      ...row,
                      name: (row.count ?? 1) > 1 ? `${row.name} ×${row.count}` : row.name,
                      relation: row.depth != null ? `d${row.depth} ${row.relation}` : row.relation,
                      target: row.resolved && row.targetPath ? `${row.targetPath}:${row.targetLine ?? 0}` : null,
                    })),
                    ...r.ambiguous.map((d) => ({ name: symbol, kind: d.kind, containerName: d.containerName, path: d.path, line: d.line, relation: 'declaration', target: null })),
                  ],
                  // 截断 / 未验证候选：卡片给人看的提示（截断文案不再借用 search 的
                  // 「加 include/exclude」——code_index 现在真有这对参数）
                  note: r.truncated
                    ? tCurrent('uiSurface.graphTruncatedCallout', { count: r.rows.length })
                    : r.unresolved > 0
                      ? tCurrent('uiSurface.graphUnverifiedCallout', { count: r.unresolved })
                      : undefined,
                  labels: {
                    symbol: tCurrent('uiSurface.columnSymbol'),
                    kind: tCurrent('uiSurface.columnKind'),
                    relation: tCurrent('uiSurface.columnRelation'),
                    file: tCurrent('uiSurface.columnFile'),
                    line: tCurrent('uiSurface.columnLine'),
                    target: tCurrent('uiSurface.columnTarget'),
                  },
                })
              : null
          this.addToolResult(t.id, text, false, undefined, undefined, surface?.descriptor)
          return
        }

        // ── list_dir：原生 fs 列举（2026-12-01 去 shell 化收尾）──────────
        // 旧 `ls -la | tail | head`（Windows 每次冷起 PowerShell）退役。语义
        // 对齐旧臂：非递归含隐藏文件、递归恰两层且跳过隐藏名、limit 缺省
        // 100 / offset 分页；输出给模型的是「类型+权限 大小 mtime 名字」。
        if (t.name === 'list_dir') {
          const raw = (t.input || {}) as Record<string, unknown>
          const r = await getHost().listDirectory({
            dirPath: this.resolveWorkspacePath(String(raw.dir_path ?? '')),
            recursive: raw.recursive === true,
            offset: raw.offset != null ? Number(raw.offset) : undefined,
            limit: raw.limit != null ? Number(raw.limit) : undefined,
          })
          t.status = 'completed'
          if (!r.ok) {
            const msg = `Error: ${r.error || 'list_dir failed'}`
            t.exitCode = 1; t.output = msg
            this.addToolResult(t.id, msg, true)
            return
          }
          t.exitCode = 0
          let text: string
          if (raw.recursive === true) {
            const paths = r.paths ?? []
            text = paths.length > 0 ? paths.join('\n') : 'No entries.'
          } else {
            const entries = r.entries ?? []
            text = entries.length > 0
              ? entries.map((e) =>
                `${e.mode} ${String(e.size).padStart(10)} ${e.mtime ? e.mtime.slice(0, 16).replace('T', ' ') : '????-??-?? ??:??'} ${e.name}`,
              ).join('\n')
              : 'No entries.'
          }
          // 帽截断从旧臂的「条数等于 limit 自己猜」改为一句诚实说明（与
          // search/find 同形）。
          if (r.truncated) text += '\n\n[truncated at the requested limit — raise limit or offset to see more]'
          t.output = text
          this.addToolResult(t.id, text, false)
          return
        }

        // ── 未知只读工具：诚实失败（不再拼 shell 串）──────────────────
        // 旧 fallthrough 会把任意工具名交给命令构建器（default 臂 exit 1）。
        // 现在 read-tier 的每个成员都有自己的原生分支；走到这里说明接线错误，
        // 直接说清楚，不 spawn 任何进程。
        const unknown = `Error: read-tier tool "${t.name}" has no executor branch — this is a wiring bug, not a command`
        t.status = 'completed'; t.exitCode = 1; t.output = unknown
        this.addToolResult(t.id, unknown, true)
      } catch (err) {
        t.status = 'completed'; t.exitCode = -1
        const m = `Error: ${err instanceof Error ? err.message : 'exec failed'}`
        t.output = m
        this.addToolResult(t.id, m, true)
      }
    }))
  }

  // ── Git tools (execFile via main process — never a shell string) ───

  // ── Write/Edit tools ─────────────────────────────────────────────────

  async execWorkspaceTool(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      if (t.name === 'git_commit' || t.name === 'git_restore' || t.name === 'git_worktree_add') {
        await this.execGitTool(t)
        return
      }
      if (t.name === 'write') {
        let fp = String(t.input.file_path || ''); const content = String(t.input.content || ''); const append = t.input.append === true
        if (!fp) throw new Error('file_path is required')
        fp = this.resolveWorkspacePath(fp)
        // Read-before-write gate (ENGINEERING_WORKFLOW #1): replacing bytes
        // the model has not seen — or saw but that have since changed on disk
        // — is the silent-loss case. append never destroys existing bytes and
        // a missing stat means a new file, so neither is gated. The stat runs
        // for append too: the change ledger needs "did it exist" either way.
        const existing = await getHost().getFileStat(fp)
        if (!append && existing && !existing.isDirectory) {
          const rec = this.readFilePaths.get(fp)
          if (!rec) {
            throw new Error(`${fp} already exists and has not been read in this session — read it before replacing it (or use a new file name / append: true)`)
          }
          this.assertNotPartialRead(fp, rec)
          await this.assertUnchangedOnDisk(fp, existing, rec)
        }
        const bytes = utf8ByteLength(content)
        const done = `Written ${bytes} bytes to ${fp}${append ? ' (appended)' : ''}`
        t.output = `Writing ${bytes} bytes to ${fp}...`; this.notify()
        const result = await writeFileChunked(fp, content, append)
        if (result.success) {
          await this.refreshReadSignature(fp)
          // A fresh file or an append is measurable; overwriting one whose old
          // bytes were never read is not — that lands in the ledger's
          // uncountable set rather than being guessed from `existing.size`.
          const lineDelta = existing && !append ? undefined : { added: countTextLines(content), removed: 0 }
          this.fileChanges.note(fp, existing ? 'modified' : 'created', lineDelta, lineDelta ? writeSegment(content, append) : undefined)
        }
        // Soft gate (2026-10-27): the manual's ≤5KB-per-call advice, echoed in
        // the result when a call blows past it. Deliberately NOT a rejection —
        // a legit large generated file must not be blocked, the note only
        // keeps the discipline visible (split writes are easier to review
        // and cheaper to retry).
        const sizeNote = bytes > WRITE_SOFT_LIMIT_BYTES
          ? `\n(Note: ${Math.round(bytes / 1024)} KB in one call — keep content under 5KB per write; several consecutive writes are easier to review and cheaper to retry than one giant call.)`
          : ''
        let resultText = result.success ? done + sizeNote : `Error: ${result.error || 'Write failed'}`
        if (result.success) resultText = await this.noteSourceEdit(fp, resultText)
        t.output = result.success ? done : resultText
        this.addToolResult(t.id, resultText, !result.success)
        t.exitCode = result.success ? 0 : 1
      } else if (t.name === 'office_edit') {
        let fp = String(t.input.file_path || '')
        if (!fp) throw new Error('file_path is required')
        fp = this.resolveWorkspacePath(fp)
        // One tool, three formats: the file's extension picks the service
        // (the three main-side editors are unchanged behind the router).
        const ext = fp.slice(fp.lastIndexOf('.')).toLowerCase()
        const format = ext === '.docx' ? 'docx' : ext === '.pptx' ? 'pptx' : ext === '.xlsx' ? 'xlsx' : null
        if (!format) {
          throw new Error(`office_edit 支持 .docx / .xlsx / .pptx，收到「${ext || '无扩展名'}」——读取用 office_read，生成新文件用 office_export`)
        }
        const ops = Array.isArray(t.input.ops) ? t.input.ops : []
        if (ops.length === 0) throw new Error('ops is required (至少一个写入算子；读取 / 定位用 office_read)')
        // Validated BEFORE the service on purpose: the editors back up and
        // snapshot before applying ops, so a batch that could never apply
        // must be refused here — and the read-shaped ops this tool used to
        // carry (docx/pptx outline, xlsx inspect) get their migration hint
        // instead of a backup for nothing (office_read owns reading now).
        for (const op of ops) {
          const kind = String((op as { op?: unknown })?.op ?? '')
          if (kind === 'outline' || kind === 'inspect') {
            throw new Error(`op「${kind}」已由 office_read 承担——office_edit 只做写入。先用 office_read（分页、带段落索引/单元格地址/shape id）再回来编辑。`)
          }
          if (!OFFICE_EDIT_OPS[format].has(kind)) {
            throw new Error(`未知 op「${kind || '(缺失)'}」（${format} 的写入算子: ${[...OFFICE_EDIT_OPS[format]].join(', ')}）`)
          }
        }
        // Read-before-write gate (same contract as text write/edit): an
        // existing office file must have been read IN FULL this session and
        // must not have changed on disk since. dry_run previews also gate —
        // they run the same engine against the same file.
        const existingOffice = await getHost().getFileStat(fp)
        if (existingOffice && !existingOffice.isDirectory) {
          const rec = this.readFilePaths.get(fp)
          if (!rec) {
            throw new Error(`office_edit requires a prior read of ${fp} in this session — call office_read on it first, then retry`)
          }
          this.assertNotPartialRead(fp, rec)
          await this.assertUnchangedOnDisk(fp, existingOffice, rec)
        }
        // dry_run (2026-12-19): the main-side engines still run (gates, checks
        // and warnings are the preview) but nothing is written, no backup is
        // minted and no workspace snapshot is created.
        const dryRun = t.input.dry_run === true
        t.output = `${dryRun ? 'Previewing' : 'Editing'} ${fp} (${ops.length} op${dryRun ? ', dry run' : ''})...`; this.notify()
        // The three office editors share one result shape; the bridge unions
        // them, so the consumer reads through this common view.
        const result = (format === 'docx'
          ? await getHost().editDocx({ filePath: fp, ops: ops as never, workspaceDir: this.opts.workspaceDir, dryRun })
          : format === 'pptx'
            ? await getHost().editPptx({ filePath: fp, ops: ops as never, workspaceDir: this.opts.workspaceDir, dryRun })
            : await getHost().editXlsx({ filePath: fp, ops: ops as never, workspaceDir: this.opts.workspaceDir, dryRun })) as {
          success: boolean
          error?: string
          results?: Array<{ index: number; op: string; ok: boolean; detail: string }>
          outline?: Array<Record<string, unknown>>
          tables?: Array<{ index: number; rows: number; cols: number }>
          warnings?: string[]
          checks?: Array<{ id: string; status: string; detail: string }>
          backup?: string
          diff?: string
          changeSummary?: string
          dryRun?: boolean
        }
        if (result.success) {
          const isDryRun = result.dryRun === true
          const allResults = (result.results ?? []) as Array<{ index: number; op: string; ok: boolean; detail: string }>
          const detail = allResults.filter((r) => r.ok).map((r) => r.detail).join('; ')
          const summary = isDryRun
            ? `Dry run (未写入 ${fp}): ${detail || 'ok'}`
            : `Edited ${fp}: ${detail || 'done'}${result.backup ? ` (备份: ${result.backup})` : ''}`
          // P2.5: append change summary and diff preview
          const parts = [summary]
          if (isDryRun) parts.push('(dry run — 文件未修改，未创建备份)')
          if (result.changeSummary) parts.push(`变更摘要:\n${result.changeSummary}`)
          // Deterministic delivery assertions from the engine (conservation /
          // hygiene / fidelity proof) — always rendered, warnings first.
          if ((result.warnings ?? []).length > 0) {
            parts.push(`注意:\n${(result.warnings ?? []).map((w) => `⚠ ${w}`).join('\n')}`)
          }
          if ((result.checks ?? []).length > 0) {
            const mark = (status: string): string => status === 'pass' ? '✓' : status === 'warn' ? '⚠' : 'ℹ'
            parts.push(`交付检查:\n${(result.checks ?? []).map((c) => `${mark(c.status)} ${c.detail}`).join('\n')}`)
          }
          // The post-edit outline rides every write batch (indexes of the
          // CURRENT state — what the next op batch edits against).
          const tables = (result.tables ?? []) as Array<{ index: number; rows: number; cols: number }>
          if (format === 'docx' && tables.length > 0) {
            parts.push(`表格:\n${tables.map((tb) => `表 ${tb.index}：${tb.rows} 行 × ${tb.cols} 列`).join('\n')}`)
          }
          const outline = (result.outline ?? []) as Array<Record<string, unknown>>
          if (outline.length > 0) {
            const isDocx = format === 'docx'
            const isPptx = format === 'pptx'
            const lines = outline.map((o) =>
              isDocx
                ? `[${o.index}] ${o.style ?? '-'}: ${String(o.text ?? '').slice(0, 80)}`
                : isPptx
                  ? `slide ${o.slide}: ${(o.shapes as Array<Record<string, unknown>> ?? []).map((s) => `[${s.shapeId}]${s.phType ? `(${s.phType})` : ''} ${String(s.text ?? '').slice(0, 40)}`).join(' | ').slice(0, 200)}`
                  : `${o.sheet}: ${o.usedRange}`,
            )
            const shown = lines.length > 120
              ? [...lines.slice(0, 120), `…（共 ${lines.length} 项，截断）`]
              : lines
            parts.push(`大纲:\n${shown.join('\n')}`)
          }
          if (result.diff) {
            // Truncate diff to last 80 lines to keep tool result readable
            const lines = result.diff.split('\n')
            const truncated = lines.length > 80 ? `... (${lines.length - 80} 行省略)\n${lines.slice(-80).join('\n')}` : result.diff
            parts.push(`变更预览:\n${truncated}`)
          }
          let toolText = parts.join('\n')
          if (!isDryRun) {
            await this.refreshReadSignature(fp)
            toolText = this.noteOfficeEdit(parts.join('\n'))
            // No delta on purpose: office diffs are the editors' own shape, not
            // unified text, and a docx "line" is not a source line.
            this.fileChanges.note(fp, 'modified')
          }
          t.output = summary
          this.addToolResult(t.id, toolText, false)
          t.exitCode = 0
        } else {
          const msg = `Error: ${result.error || 'Edit failed'}`
          t.output = msg
          this.addToolResult(t.id, msg, true)
          t.exitCode = 1
        }
      } else if (t.name === 'office_inspect') {
        let fp = String(t.input.file_path || '')
        if (!fp) throw new Error('file_path is required')
        fp = this.resolveWorkspacePath(fp)
        t.output = `Inspecting ${fp}...`; this.notify()
        const result = await getHost().inspectOffice({ filePath: fp })
        if (result.success) {
          t.output = result.summary
          // The details ARE the answer (2026-09-28): the old shape shipped the
          // one-line summary and dropped the whole computed inventory — docx
          // gave no paragraphs, xlsx not even sheet names — so every office
          // read paid for inspect AND read/python. formatInspectResult
          // self-caps under the token budget passed here, so its next-step
          // envelope survives as the true last bytes.
          this.addToolResult(t.id, formatInspectResult(result), false, undefined, INSPECT_RESULT_TOKEN_BUDGET)
          t.exitCode = 0
        } else {
          const msg = `Error: ${result.error || result.summary}`
          t.output = msg
          this.addToolResult(t.id, msg, true)
          t.exitCode = 1
        }
      } else if (t.name === 'office_read') {
        let fp = String(t.input.file_path || '')
        if (!fp) throw new Error('file_path is required')
        fp = this.resolveWorkspacePath(fp)
        t.output = `Reading ${fp}...`; this.notify()
        const result = await getHost().readOffice({
          filePath: fp,
          offset: t.input.offset != null ? Number(t.input.offset) : undefined,
          limit: t.input.limit != null ? Number(t.input.limit) : undefined,
          tables: t.input.tables === true,
          sheet: typeof t.input.sheet === 'string' && t.input.sheet !== '' ? t.input.sheet : undefined,
          range: typeof t.input.range === 'string' && t.input.range !== '' ? t.input.range : undefined,
          slide: t.input.slide != null ? Number(t.input.slide) : undefined,
          outline: t.input.outline === true,
        })
        if (result.success) {
          // Read-before-write ledger: a complete structural read licenses a
          // later office_edit; a paged/outline/inventory/single-slide read is
          // recorded as partial and does not.
          try {
            const st = await getHost().getFileStat(fp)
            if (st && !st.isDirectory) {
              const complete = isOfficeReadComplete(result, {
                offset: t.input.offset != null ? Number(t.input.offset) : undefined,
                outline: t.input.outline === true,
                slide: t.input.slide != null ? Number(t.input.slide) : undefined,
              })
              this.readFilePaths.set(fp, {
                mtime: st.mtime, size: st.size,
                ...(complete ? {} : { partial: true }),
              })
            }
          } catch { /* ledger is best-effort; the gate re-demands a read */ }
          t.output = result.summary
          // The formatted read IS the answer (the inspect lesson, 2026-09-28):
          // the executor never ships the summary alone. formatOfficeReadResult
          // self-caps under the budget passed here, so the next-step envelope
          // (offset/slide/sheet) survives as the true last bytes.
          this.addToolResult(t.id, formatOfficeReadResult(result), false, undefined, MAX_READ_RESULT_TOKENS)
          t.exitCode = 0
        } else {
          const msg = `Error: ${result.error || result.summary}`
          t.output = msg
          this.addToolResult(t.id, msg, true)
          t.exitCode = 1
        }
      } else if (t.name === 'office_search') {
        let fp = String(t.input.file_path || '')
        if (!fp) throw new Error('file_path is required')
        fp = this.resolveWorkspacePath(fp)
        const query = String(t.input.query || '')
        if (!query) throw new Error('query is required')
        t.output = `Searching ${fp}...`; this.notify()
        const result = await getHost().searchOffice({
          filePath: fp,
          query,
          regex: t.input.regex === true,
          caseSensitive: t.input.case_sensitive === true,
          sheet: typeof t.input.sheet === 'string' && t.input.sheet !== '' ? t.input.sheet : undefined,
          slide: t.input.slide != null ? Number(t.input.slide) : undefined,
        })
        if (result.success) {
          t.output = result.summary
          // Same contract as office_read: the formatted hits ARE the answer,
          // the follow-up-read envelope is the true last bytes.
          this.addToolResult(t.id, formatOfficeSearchResult(result), false, undefined, MAX_READ_RESULT_TOKENS)
          t.exitCode = 0
        } else {
          const msg = `Error: ${result.error || result.summary}`
          t.output = msg
          this.addToolResult(t.id, msg, true)
          t.exitCode = 1
        }
      } else if (t.name === 'office_export') {
        // deck 参数已退役（设计路线，PLAN-pptx-html-route）：executor 是
        // export_document 的唯一生产调用方，不转发 deck——旧会话的模型必须
        // 在这里就得到指引，而不是 deck 被静默丢弃后按 content 走 markdown
        // 兜底，或 deck 单独出现时只收到通用的「三选一」报错（服务层的同款
        // 消息只有测试能触达，review_20261006 中9）。文案与
        // svcExportDocument 的退役分支逐字一致。
        if (t.input.deck !== undefined && t.input.deck !== null) {
          throw new Error('deck 参数已退役——从零做 PPT 一律走设计路线：write tokens.css + deck.html 后给 htmlPath（见 office 技能 references/pptx.md）')
        }
        const format = String(t.input.format || '')
        if (!['docx', 'xlsx', 'csv', 'pptx', 'pdf'].includes(format)) throw new Error(`format 必须是 docx / xlsx / csv / pptx / pdf 之一`)
        const content = typeof t.input.content === 'string' && t.input.content.trim() !== '' ? t.input.content : undefined
        const sourcePath = typeof t.input.sourcePath === 'string' && t.input.sourcePath.trim() !== '' ? t.input.sourcePath : undefined
        const htmlPath = typeof t.input.htmlPath === 'string' && t.input.htmlPath.trim() !== '' ? t.input.htmlPath : undefined
        const blocks = t.input.blocks
        const design = t.input.design
        const hasBlocks = blocks !== undefined && blocks !== null
        if (design !== undefined && design !== null && !hasBlocks) {
          throw new Error('design 仅与 blocks 搭配：结构化文档传 { blocks, design? }，Markdown 路线用 frontmatter')
        }
        if (hasBlocks) {
          if (format !== 'docx' && format !== 'pdf') throw new Error(`blocks 仅支持 format docx / pdf——收到「${format}」`)
          if (content || sourcePath || htmlPath) throw new Error('blocks 与 content / sourcePath / htmlPath 四选一：结构化文档只给 blocks（+ design）')
        } else {
          if (!content && !sourcePath && !htmlPath) throw new Error('content / sourcePath / htmlPath 三选一（结构化文档给 blocks）')
          if (htmlPath && format !== 'pptx') throw new Error('htmlPath 仅支持 format pptx——设计路线只产幻灯片')
          if (htmlPath && content) throw new Error('htmlPath 与 content 二选一：设计路线的 HTML 先 write 成文件再走 htmlPath')
          if (htmlPath && sourcePath) throw new Error('htmlPath 与 sourcePath 二选一')
        }
        const fontSize = t.input.fontSize
        if (fontSize !== undefined) {
          if (typeof fontSize !== 'number' || !Number.isFinite(fontSize)) throw new Error(`fontSize 需是 6–72 的数字（磅），收到「${fontSize}」`)
          if (format !== 'docx' && format !== 'pdf') throw new Error(`fontSize 仅支持 format docx / pdf——收到「${format}」`)
        }
        const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
        const rawPath = String(t.input.file_path || '') || `export-${stamp}.${format}`
        const fp = this.resolveWorkspacePath(rawPath)
        t.output = `Exporting ${format.toUpperCase()} → ${fp}...`; this.notify()
        // Stat'd before the export so the change ledger knows whether this
        // run minted the file or replaced an earlier export — and so replacing
        // an existing export is gated like every other overwrite.
        const existingExport = await getHost().getFileStat(fp)
        const existedBefore = existingExport != null
        if (existingExport && !existingExport.isDirectory) {
          const rec = this.readFilePaths.get(fp)
          if (!rec) {
            throw new Error(`${fp} already exists and has not been read in this session — read it before replacing it (or use a new file name)`)
          }
          this.assertNotPartialRead(fp, rec)
          await this.assertUnchangedOnDisk(fp, existingExport, rec)
        }
        const result = await getHost().exportDocument({ format: format as 'docx' | 'xlsx' | 'csv' | 'pptx' | 'pdf', content, sourcePath, htmlPath, fontSize, filePath: fp, blocks, design })
        if (result.success) {
          await this.refreshReadSignature(result.path || fp)
          // No delta: an export writes a document/blob whose line count is not
          // a source-diff line count (csv/pdf/docx all land here).
          this.fileChanges.note(result.path || fp, existedBefore ? 'modified' : 'created')
          const summary = `Exported ${result.path} (${Math.round((result.bytes ?? 0) / 1024)} KB)${result.report ? `\n${result.report}` : ''}`
          t.output = summary
          this.addToolResult(t.id, summary, false)
          t.exitCode = 0
        } else {
          const msg = `Error: ${result.error || 'Export failed'}`
          t.output = msg
          this.addToolResult(t.id, msg, true)
          t.exitCode = 1
        }
      } else if (t.name === 'edit') {
        const rawFp = String(t.input.file_path || '')
        if (!rawFp) throw new Error('file_path is required')
        if (String(t.input.diff || '')) {
          throw new Error('edit no longer supports diff — use old_str/new_str with file_path')
        }
        const fp = this.resolveWorkspacePath(rawFp)
        const oldStr = String(t.input.old_str || ''); const newStr = String(t.input.new_str || ''); const multi = t.input.multi === true
        if (!oldStr) throw new Error('old_str is required')
        // Read-before-write gate (ENGINEERING_WORKFLOW #1), with the
        // exact-match pass (PLAN-lazy-tool-call §13-C, ruling ⑤): a path
        // never read this session still goes through when old_str matches
        // the disk bytes EXACTLY ONCE — that is itself proof the content is
        // not stale, so the engine reads the file, records the ledger entry
        // and notes the auto-read on the result. No match or multiple
        // matches (and every write) keep the old refusal.
        let rec = this.readFilePaths.get(fp)
        let autoRead = false
        let partialLicense: { startLine: number; endLine: number; oldStr: string; newStr: string } | null = null
        if (!rec) {
          let current: string | null | undefined
          try {
            const host = getHost() as unknown as { readFile?: (filePath: string) => Promise<string | null> }
            if (typeof host.readFile === 'function') current = await host.readFile(fp)
          } catch { current = undefined }
          if (typeof current !== 'string') {
            throw new Error(`edit requires a prior read of ${fp} in this session — call read on it first, then retry (a path seen in search/list_dir output does not count)`)
          }
          // Same CRLF normalization as main-side svcEditFile.
          const count = current.replace(/\r\n/g, '\n').split(oldStr.replace(/\r\n/g, '\n')).length - 1
          if (count !== 1) {
            const what = count === 0 ? 'no occurrence' : `${count} occurrences`
            throw new Error(`edit requires a prior read of ${fp} in this session — call read on it first, then retry (a path seen in search/list_dir output does not count; old_str matched ${what} on disk)`)
          }
          await this.refreshReadSignature(fp)
          autoRead = true
          rec = this.readFilePaths.get(fp)
        }
        const statBeforeEdit = await getHost().getFileStat(fp)
        await this.assertUnchangedOnDisk(fp, statBeforeEdit, rec!, oldStr)
        if (rec!.partial) {
          const check = await this.checkPartialEdit(fp, rec!, oldStr, newStr, multi)
          if (!check.allowed) {
            if (check.reason === 'count' && check.total != null && check.total > 1 && check.normalized && check.normalizedOld) {
              throw new Error(`${editAmbiguousError(fp, check.normalized, check.normalizedOld)}\n${fp} was only partially read in this session — multi replacements and edits outside the observed ranges require the whole file.${formatReadCoverage(rec!)}`)
            }
            const why = check.reason === 'multi'
              ? ' multi:true requires the whole file to be read.'
              : check.reason === 'outside'
                ? ' This occurrence is outside the read ranges — read that range first.'
                : check.reason === 'count'
                  ? (check.total === 0 ? ' old_str does not currently match the file.' : ' old_str does not match uniquely.')
                  : ''
            const spanTxt = check.spans && check.spans.length > 0
              ? ` old_str matches at ${check.spans.map((s) => s.startLine === s.endLine ? `line ${s.startLine}` : `lines ${s.startLine}-${s.endLine}`).join(', ')}${(check.total ?? 0) > check.spans.length ? ` (+${(check.total ?? 0) - check.spans.length} more)` : ''}.`
              : ''
            const miss = check.reason === 'count' && check.total === 0 && check.normalized && check.normalizedOld
              ? `\n${editMissError(fp, check.normalized, check.normalizedOld)}`
              : ''
            throw new Error(`${fp} was only partially read in this session — read the whole file before editing or replacing it (offset=1, no pattern, until EOF).${formatReadCoverage(rec!)}${spanTxt}${why}${miss}`)
          }
          partialLicense = { startLine: check.startLine, endLine: check.endLine, oldStr: check.oldStr, newStr: check.newStr }
        }

        const result = await getHost().editFile({ filePath: fp, oldStr, newStr, multi })
        if (result.success) {
          const preserve = rec!.partial && partialLicense && rec!.ranges
            ? { partial: true, ...adjustRangesAfterEdit(rec!.ranges, rec!.totalLines, { startLine: partialLicense.startLine, endLine: partialLicense.endLine }, partialLicense.oldStr, partialLicense.newStr) }
            : rec!.partial ? { partial: true, ranges: rec!.ranges, totalLines: rec!.totalLines } : undefined
          await this.refreshReadSignature(fp, preserve)
          // `multi` replaces every occurrence, so the delta scales with the
          // replacements the host actually applied (a missing count = the
          // one replacement a successful call must have made).
          const times = result.replacements ?? 1
          this.fileChanges.note(
            fp,
            'modified',
            { added: countTextLines(newStr) * times, removed: countTextLines(oldStr) * times },
            replaceSegment(oldStr, newStr, times),
          )
        }
        // 落点回执（2026-11-29）：成功侧不再盲——首个替换点的落点行 + 5 行
        // 新正文随回执走，模型不重读就确认「改在了对的位置」。
        let resultText = result.success
          ? `Replaced ${result.replacements} occurrence(s) in ${fp}${formatEditContextAfter(result.contextAfter)}`
          : `Error: ${result.error || 'Edit failed'}`
        const autoNote = autoRead
          ? `\n(Note: ${fp} had not been read this session — auto-read to confirm old_str matched exactly once.)`
          : ''
        if (result.success && autoNote) resultText += autoNote
        if (result.success) resultText = await this.noteSourceEdit(fp, resultText)
        t.output = result.success ? `Replaced ${result.replacements} occurrence(s) in ${fp}${autoNote}` : resultText
        this.addToolResult(t.id, resultText, !result.success)
        t.exitCode = result.success ? 0 : 1
      }
    } catch (err) { const em = `Error: ${err instanceof Error ? err.message : 'exec failed'}`; t.output = em; this.addToolResult(t.id, em, true); t.exitCode = -1 }
    t.status = 'completed'; this.notify()
  }

  // ── MCP tools ─────────────────────────────────────────────────────────
  async execGitTool(t: ToolUseBlock): Promise<void> {
    return execGitTool({ opts: this.opts, addToolResult: this.addToolResult, notify: this.notify }, t)
  }

  async execMCPTool(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const serverId = this.mcpToolOwner.get(t.name)
      if (!serverId) throw new Error(`No MCP server provides tool "${t.name}"`)
      const result = await getHost().mcpCallTool(serverId, t.name, { ...t.input })
      if (result.success) {
        const raw = typeof result.result === 'object' && result.result !== null
          ? JSON.stringify(result.result, null, 2)
          : String(result.result || '')
        const text = await saveImagesInText(raw)
        // No per-server truncation — the global guardrail in addToolResult caps it.
        t.exitCode = 0; t.status = 'completed'
        this.addToolResult(t.id, text, false)
      } else {
        t.exitCode = 1; t.status = 'completed'
        this.addToolResult(t.id, `MCP error: ${result.error || 'Unknown'}`, true)
      }
    } catch (err) {
      t.exitCode = 1; t.status = 'completed'
      this.addToolResult(t.id, `MCP error: ${err instanceof Error ? err.message : 'Unknown'}`, true)
    }
    this.notify()
  }

  async execInstall(t: ToolUseBlock): Promise<void> {
    return execInstallTool(this, t)
  }

  /** PLAN-plan-split v2 R1: the sub-agent's one growth channel — merge its
   *  proposed subtasks into the PARENT plan. Gated on opts.spawnPlanSplit
   *  (toolset gate) AND the spawn-manager bridge (parentPlanMerge); absent
   *  either, the tool is not in the toolset anyway and the call is rejected
   *  with an actionable error. */
  createSubPlan(children: SplitChildSpec[], reason?: string): { ok: true; nodeIds: string[] } | { ok: false; reason: string } {
    if (this.opts.sessionRole !== 'subagent' || !this.opts.spawnPlanSplit) {
      return { ok: false, reason: 'create_sub_plan is only available to a sub-agent executing a splittable plan node.' }
    }
    return this.parentPlanMerge?.(children, reason) ?? { ok: false, reason: 'no parent plan channel — the bridge was not wired' }
  }

  async execCreateSubPlan(t: ToolUseBlock): Promise<void> {
    return execCreateSubPlanTool(this, t)
  }

  async execPickSkill(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const sm = this.opts.skillManager; const skillName = String(t.input?.name || '').trim()
      // Expert/spawn skill whitelist: skills outside the pack are off-limits
      // (`undefined` = no restriction; an empty set blocks every skill).
      // Experiences stay readable — they're progressive-disclosure records.
      // The gate therefore fires on REGISTERED SKILLS only (audit 2026-10-10
      // #9): the old pre-check rejected every name before the experience
      // lookup, so a restricted expert could not read any experience at all —
      // the opposite of this comment. The intent branch below mirrors it.
      const allowedSkillSet = this.opts.allowedSkills ? new Set(this.opts.allowedSkills) : null
      if (skillName) {
        t.output = `Looking up skill: ${skillName}...`; this.notify()
        const skill = sm!.getSkill(skillName)
        if (skill && allowedSkillSet && !allowedSkillSet.has(skillName)) {
          const msg = `Skill "${skillName}" is not in this session's allowed skills (${[...allowedSkillSet].join(', ')}). Work with what's available.`
          this.addToolResult(t.id, msg, true); t.exitCode = 1; t.status = 'completed'; this.notify(); return
        }
        if (skill) {
          const def = await this.freshSkillDefinition(skillName, skill.definition)
          touchSkillUse(skill.definition.name)
          this.addToolResult(t.id, formatSelectedSkill(skill.definition.name, def, this.opts.skillsDir), false)
          t.exitCode = 0; t.status = 'completed'; this.notify(); return
        }
        // 技能注册表未命中 → 经验页（PLAN-experience-sop B2）。解析序即判词：
        // 同名时上面的已安装技能先赢，这里只接经验名/别名。
        const page = await resolveExperiencePage(skillName)
        if (page) {
          await touchExperiencePage(page.id)
          this.addToolResult(t.id, formatSelectedExperience(page), false)
          t.exitCode = 0; t.status = 'completed'; this.notify(); return
        }
        this.addToolResult(t.id, `Skill "${skillName}" not found.`, true); t.exitCode = 1; t.status = 'completed'; this.notify(); return
      }
      const intent = String(t.input?.intent || '')
      if (!intent) throw new Error('Either "name" or "intent" must be provided')
      t.output = `Selecting best skill for: ${intent.slice(0, 80)}...`; this.notify()
      const enabledSkills2 = sm!.getEnabledSkills().filter(s => !allowedSkillSet || allowedSkillSet.has(s.definition.name))
      const expPages = await enabledExperiencePages()
      if (enabledSkills2.length === 0 && expPages.length === 0) { this.addToolResult(t.id, 'No skills or experiences available.', false); t.exitCode = 0; t.status = 'completed'; this.notify(); return }
      // 候选表 = 已启用技能 + [experience] 活经验页（PLAN-experience-sop B1）；
      // 经验曝光的另一半走 state block hint（E6，推式）——这里是拉式，两道并行。
      const combinedList = [
        ...enabledSkills2.map(s => `- ${s.definition.name}: ${s.definition.description} (${s.definition.category})`),
        ...expPages.map(experienceCandidateLine),
      ].join('\n')
      const selectedName = await this.skillSelectionAgent.execute(
        { intent, skillsList: combinedList },
        { llmConfig: { adapter: this.opts.adapter, apiKey: this.opts.apiKey || '', baseURL: this.opts.baseURL, model: this.opts.model, modelMaxTokens: this.opts.maxTokens }, maxOutputTokens: 200 }
      )
      if (!selectedName) { this.addToolResult(t.id, 'No matching skill found.', false); t.exitCode = 0; t.status = 'completed'; this.notify(); return }
      const cleanName = selectedName.trim()
      // 与名字分支同一裁定（audit 2026-10-10 #9）：白名单只拦已注册技能。候选表
      // 里的经验不在白名单语义内（progressive disclosure，只读知识无需授权），
      // 选中经验必须放行，否则受限专家看到的候选永远选不中。
      const selectedSkill = sm!.getSkill(cleanName)
      if (selectedSkill && allowedSkillSet && !allowedSkillSet.has(cleanName)) {
        this.addToolResult(t.id, `"${cleanName}" selected but it is outside this session's allowed skills. Pick from: ${[...allowedSkillSet].join(', ')}.`, true)
        t.exitCode = 1; t.status = 'completed'; this.notify(); return
      }
      if (selectedSkill) {
        const def = await this.freshSkillDefinition(cleanName, selectedSkill.definition)
        touchSkillUse(cleanName)
        this.addToolResult(t.id, formatSelectedSkill(cleanName, def, this.opts.skillsDir), false)
        t.exitCode = 0; t.status = 'completed'; this.notify(); return
      }
      // 选中名不是注册技能 → 经验页（候选表里 [experience] 行的 title/alias）。
      const pickedExp = await resolveExperiencePage(cleanName)
      if (pickedExp) {
        await touchExperiencePage(pickedExp.id)
        this.addToolResult(t.id, formatSelectedExperience(pickedExp), false)
        t.exitCode = 0; t.status = 'completed'; this.notify(); return
      }
      this.addToolResult(t.id, `"${cleanName}" selected but not available.`, true); t.exitCode = 1
    } catch (err) { this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'pick_skill failed'}`, true); t.exitCode = -1 }
    t.status = 'completed'; this.notify()
  }

  /** Page tools (PLAN-browser-extension M2.3): forward to the browser extension
   *  bound to this session and wait for its answer. The host rejects when no
   *  client is bound, which lands here as an `is_error` result — the loop keeps
   *  going and the model can choose another path (§3.4.3). */
  async execPageTool(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const sessionId = this.opts.conversationId || ''
      const result = await getHost().hostedToolCall(t.name, { ...(t.input || {}) }, { sessionId })
      t.exitCode = 0
      t.status = 'completed'
      this.addToolResult(t.id, typeof result === 'string' ? result : JSON.stringify(result, null, 2), false)
    } catch (err) {
      t.exitCode = -1
      t.status = 'completed'
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : '页面工具执行失败'}`, true)
    }
    this.notify()
  }

  /** Page reads run in parallel — they only look, and their per-tool timeouts
   *  are independent. Writes go through execPageTool one at a time. */
  async execPageReadTools(tools: ToolUseBlock[]): Promise<void> {
    await Promise.all(tools.map((t) => this.execPageTool(t)))
  }

  /** Browser Use (A-M1): run a JS snippet against the host browser runtime.
   *  Screenshots come back as images[] and flow through the existing
   *  base64→tmp-file channel so they render inline in the transcript. */
  /** 通用脚本执行模式（PLAN-code-mode）：一段 JS 编排 agent.* facade，主进程
   *  node:vm 沙盒跑完只回精简结果。脚本内的文件写入经 facade 记入 writes[]，
   *  在这里折入会话改动台账（着色/只看改动树自动跟上）——与 write/edit 的
   *  记账点同形（tool-executors:929/:1195），首触定 kind 的语义在台账侧。 */
  async execScript(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      // Empty code is legal (kernel self-check): the manifest instead of a run.
      const code = String(t.input?.code || '')
      const timeoutMs = Number(t.input?.timeoutMs) || undefined
      const r = await getHost().scriptRunCode(code, { timeoutMs, conversationId: this.opts.conversationId, denyInstructionWrites: this.opts.sessionRole === 'subagent' || this.opts.spawnedToolset === true })
      // Script reads license later direct edits/writes: register each path
      // read through agent.workspace.read into the read-before-write ledger,
      // fingerprinted by the post-run stat (so a script's own write/refresh is
      // already current). Failed runs return no result text, so they do not
      // count as "seen" — only successful runs record reads.
      if (!r.error && r.reads.length > 0) {
        const seen = new Set<string>()
        for (const p of r.reads) {
          const fp = this.resolveWorkspacePath(p)
          if (seen.has(fp)) continue
          seen.add(fp)
          try {
            const st = await getHost().getFileStat(fp)
            if (st && !st.isDirectory) this.readFilePaths.set(fp, { mtime: st.mtime, size: st.size })
          } catch { /* stat failure leaves the ledger untouched */ }
        }
      }
      const parts: string[] = []
      if (r.error) parts.push(`Error: ${r.error}`)
      parts.push(r.result.includes('\n') ? `Result:\n${r.result}` : `Result: ${r.result}`)
      if (r.console.length > 0) {
        // 诚实帽（2026-12-27，script/browser 两 kernel 同刀）：旧形态第 21 行起
        // 静默蒸发——脚本若用 console.log 吐大输出，模型看到的是「全部」。
        const shown = r.console.slice(0, 20)
        const dropped = r.console.length - shown.length
        parts.push(`Console:\n${shown.join('\n')}${dropped > 0 ? `\n…[console: 还有 ${dropped} 行未显示]` : ''}`)
      }
      if (r.writes.length > 0) {
        // Writes 清单带可计 op 的 ± 尾注（2027-01-02：script 的 edit/write 新建/
        // 追加已在主进程 facade 算出 delta，结果文本承载它，产物卡与台账都能
        // 对上——此前 script 侧只回 {path, kind}，一次脚本 edit 就让整个文件
        // 行被粘性规则打成「未计行数」）。覆盖已有文件的整文件写仍不带尾注。
        const writeLine = (w: { kind: string; path: string; delta?: { added: number; removed: number } }): string =>
          `- [${w.kind}] ${w.path}${w.delta ? ` (+${w.delta.added} −${w.delta.removed})` : ''}`
        parts.push(`Writes (${r.writes.length}):\n${r.writes.map(writeLine).join('\n')}`)
        // 台账：与 write/edit 同款记账（首触定 kind 在台账侧 no-op），着色树
        // 与「只看本会话改动」纯消费这份台账。verify-streak 走 noteSourceEdits
        // 一次（整个脚本算一次「编辑时刻」，多文件不重复计）。
        for (const w of r.writes) this.fileChanges.note(w.path, w.kind, w.delta)
      }
      t.exitCode = r.error ? 1 : 0
      t.status = 'completed'
      const text = parts.join('\n\n')
      const finalText = r.writes.length > 0 ? await this.noteSourceEdits(r.writes.map((w) => w.path), text) : text
      const firstImage = r.images[0]
      this.addToolResult(t.id, finalText, !!r.error, firstImage?.base64)
    } catch (err) {
      t.exitCode = -1
      t.status = 'completed'
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'script run failed'}`, true)
    }
    this.notify()
  }

  async execBrowser(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      // Empty code is legal (PLAN-tool-issues A4-r): the kernel answers with
      // the live capability manifest instead of running anything.
      const code = String(t.input?.code || '')
      const timeoutMs = Number(t.input?.timeoutMs) || undefined
      const r = await getHost().browserRunCode(code, { timeoutMs, conversationId: this.opts.conversationId })
      const parts: string[] = []
      if (r.error) parts.push(`Error: ${r.error}`)
      // A multi-line payload (a snapshot: numbered index, then the ARIA tree) gets
      // its own line — `Result: ── 交互元素编号 [N] ──` reads as a heading glued to
      // a label. Single values (`clicked`, `42`) keep the one-line form.
      parts.push(r.result.includes('\n') ? `Result:\n${r.result}` : `Result: ${r.result}`)
      if (r.console.length > 0) {
        // 诚实帽（2026-12-27，script/browser 两 kernel 同刀）：旧形态第 21 行起
        // 静默蒸发——脚本若用 console.log 吐大输出，模型看到的是「全部」。
        const shown = r.console.slice(0, 20)
        const dropped = r.console.length - shown.length
        parts.push(`Console:\n${shown.join('\n')}${dropped > 0 ? `\n…[console: 还有 ${dropped} 行未显示]` : ''}`)
      }
      // imageData 通道一次只载一张（audit 2026-10-10 #7）：旧文案谎报 N 张已
      // 附加，第 2+ 张其实静默丢弃——如实说，并把取回方式指出来。
      if (r.images.length === 1) parts.push('[1 张截图已附加]')
      else if (r.images.length > 1) parts.push(`[${r.images.length} 张截图：仅第 1 张已附加为图片——要看其余的，把 emitImage 拆到单独的调用里逐张取]`)
      t.exitCode = r.error ? 1 : 0
      t.status = 'completed'
      const text = parts.join('\n\n')
      // imageData is raw base64 (UI prepends the data: prefix); the model gets
      // the textual summary — visual reasoning keeps riding the snapshot.
      const firstImage = r.images[0]
      this.addToolResult(t.id, text, !!r.error, firstImage?.base64)
    } catch (err) {
      t.exitCode = -1
      t.status = 'completed'
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'browser run failed'}`, true)
    }
    this.notify()
  }

  async execWebFetch(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      const url = String(t.input?.url || '').trim()
      if (!url) throw new Error('url is required')
      const method = String(t.input?.method || 'GET').toUpperCase()
      const headers = t.input?.headers as Record<string, string> | undefined
      const body = t.input?.body !== undefined ? String(t.input.body) : undefined
      const result = await getHost().apiFetch(url, { method, headers, body })
      if (result === null) throw new Error('Request failed or was blocked')

      // Only the caller's own maxLength clips here — the global guardrail in
      // addToolResult (MAX_TOOL_RESULT_TOKENS + tmp/trunc offload) is the backstop.
      const raw = t.input?.raw === true
      const maxLength = t.input?.maxLength !== undefined ? Number(t.input.maxLength) : undefined
      const display = buildWebFetchDisplay(url, method, result, { raw, maxLength })
      this.addToolResult(t.id, display, false)
      t.exitCode = 0
    } catch (err) {
      this.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'fetch failed'}`, true)
      t.exitCode = -1
    }
    t.status = 'completed'; this.notify()
  }

  async execPickTool(t: ToolUseBlock, setSelectedTools: (names: string[]) => void, getActivatedTools?: () => string[]): Promise<void> {
    return pickToolImpl(this, t, setSelectedTools, getActivatedTools)
  }

  async execSpawnAgent(t: ToolUseBlock): Promise<void> {
    return spawnAgentImpl(this, t)
  }


  // ── Catch-all tool executor ───────────────────────────────────────────

  async execOtherTool(t: ToolUseBlock): Promise<void> {
    t.status = 'running'; this.notify()
    try {
      if (t.name === 'script') {
        // 通用脚本执行模式（PLAN-code-mode）：auto 路（autoOther）从这进；
        // held 路（审批放行）由 execution-flow 的 approveTool 分支直达 execScript。
        await this.execScript(t)
        return
      }
      if (await execStageFinishTool(this, t)) return
      if (await execRecallTool(this, t)) return
      if (await execMemoryTool(this, t)) return
      if (await execToolResultSearchTool(this, t)) return
      if (await execSkillCommand(this, t)) return
      this.addToolResult(t.id, `Unknown tool: ${t.name}`, true)
    } catch (err) {
      this.addToolResult(t.id, `Tool failed: ${err instanceof Error ? err.message : String(err)}`, true)
    }
  }

}