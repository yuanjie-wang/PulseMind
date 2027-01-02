import { getHost } from './host'
import { matchExperienceHints, formatExperienceHints, type ExperienceHintRecord } from '../../../shared/memory/experience-hint'
import { resolveToolFilePath } from './agent-utils'
import type { AgentMessage, TextBlock, Plan } from '../types/agent'
import type { AgentEngineOptions } from './AgentEngine'
import { getCachedSkillPrefs } from './mcp-cache'
import type { GitStatusInfo } from '../../../shared/types/git'
import type { KnowledgeStats } from '../../../shared/types/knowledge'
import { formatPlanForPrompt } from '../../../shared/plan/graph'
import { formatForcedSkillsForPrompt } from '../../../shared/expert-context'
import { isLivePage } from '../../../shared/memory-pages'
import { detectVerifyCommands } from './verify-loop'
import { formatBackgroundDuration } from '../../../shared/background-timeout'
import { PLAN_MODE_PROMPT_SECTION } from './engine/plan-mode'
import { workModePromptSection } from './engine/work-mode'

export type BackgroundNotice = import('../../../shared/types/background-tasks').BackgroundNotice
export type RunningBackgroundTask =
  | { kind?: 'process'; pid: number; name: string; startedAt?: number }
  | { kind: 'agent'; id: string; agentId?: string; taskKind: string; title: string; status: string; startedAt?: number; progress?: string }

export interface BuildSystemPromptParams {
  opts: AgentEngineOptions
  spawnSystemPrompt?: string
  spawnSystemPromptAppendix?: string
  messages: AgentMessage[]
  plan: Plan | null
  /** The enabled built-ins' usage protocols (buildToolProtocols over the SAME
   *  final toolset the request ships as schemas). Static per toolset, so it
   *  keeps the system prompt's cache contract: it only changes when the tool
   *  schemas change, which invalidates the prefix anyway. Ignored on the
   *  spawned-sub-agent path — a spawn prompt owns its whole system message. */
  toolProtocols?: string
  /** The continuation directive channel (2026-10-08 early-stop guard;
   *  2026-11-12 todo closure gate shares it): `true` renders the guard's
   *  `## Turn Continuation` section, `'todoClose'` the gate's `## Todo
   *  Closure` section — either way the state block carries it second-to-last,
   *  clock still last. Consumed by prepareLoopRequest — one request build
   *  only, never persisted, never rendered. */
  continuationNudge?: boolean | 'todoClose'
  /** Background-exit wake-ups (2026-10-28 后台任务唤醒): background: true
   *  processes that finished since the last request, as pre-formatted lines.
   *  Rendered as a `## Background Tasks` section and drained by the engine at
   *  build time — one-shot, state block only (never persisted, never
   *  rendered), so the cache contract holds. Absent → no section. */
  backgroundNotices?: import('../../../shared/types/background-tasks').BackgroundNotice[]
  /** Still-running background tasks (PLAN-background-tasks E #3) — pid+name,
   *  liveness-checked against main's ownership table at build time; startedAt
   *  renders elapsed time so a stuck job is visible. Per-turn volatile like the
   *  notices: the model's pid memory is lossy (compaction/restart). */
  runningBackgroundTasks?: RunningBackgroundTask[]
  /** PLAN-extension-handoff M3：会话自浏览器扩展移交而来——state block 的
   *  `## Handoff` 告知行（提示不是工具下架，G20 禁 availability 门控）。 */
  handoffNotice?: boolean
  /** `$`-pinned skill names for THIS turn ($-mention in the composer).
   *  Per-turn volatile — state block only, like summon. Null/empty elsewhere. */
  forcedSkills?: ReadonlyArray<string> | null
  /** 上回合的工具编排小结（2026-12-08 首用成功率刀）：铸于 prepareTurn（上回
   *  合计数 reset 前），由下一回合首个请求的 state block 消费。Per-turn
   *  volatile，与 continuationNudge 同一通道纪律：从不持久化、从不渲染。 */
  scriptSteerNote?: string
  /** Fixed core prompt for fork sub-agents (M2): skips buildCorePrompt so the
   *  child ships the parent's exact request prefix bytes. */
  fixedSystemPrompt?: string
  /** Parent session-context bytes for isolated/fork sub-agents (M2). */
  fixedSessionContext?: string | null
}

export interface BuildSystemPromptResult {
  /**
   * The cached prefix. Byte-identical across every turn of a conversation AND
   * across conversations in different workspaces (same toolset/settings): it
   * carries only contracts (identity, environment shape, tool-call format,
   * output conventions) and the global manual memory. Workspace-dependent
   * standing context lives in `sessionContext` instead — providers serialize
   * `system → tools → messages` (DeepSeek) / `tools → system → messages`
   * (Anthropic), so a workspace path here would re-bill the tool schemas and
   * every byte behind it on every cross-workspace request. No clock, no git
   * status: those ride the per-turn tail.
   *
   * That stability is the whole point. The provider's cache matches a prompt
   * prefix from token 0: one changed byte here (a timestamp, a live git
   * snapshot, a per-conversation workspace path) re-bills the tools and the
   * entire conversation.
   */
  systemPrompt: string
  /**
   * Session-lifetime standing context — project identity, project instructions,
   * project commands, workspace/scratch path, verify commands — sent as a
   * REQUEST-SCOPED LEADING message (never persisted, never rendered, never
   * compacted; see AgentEngine.prepareLoopRequest). Keeping it out of the
   * system prompt is what leaves `system + tools` byte-identical across
   * workspaces; keeping it at the FRONT of messages (instead of the per-turn
   * tail) keeps its bytes stable across turns, so the provider caches it with
   * the history after the first request. Null when there is no standing context
   * or for derived sessions (spawned sub-agents), which supply their own prompt.
   */
  sessionContext: string | null
  /**
   * Per-turn volatile state, sent as the FINAL message of the request (see
   * AgentEngine.prepareLoopRequest). Null for derived sessions (spawned
   * sub-agents), which supply their own prompt and need no session state.
   */
  stateBlock: string | null
}

export async function buildSystemPrompt(params: BuildSystemPromptParams): Promise<BuildSystemPromptResult> {
  const { opts, spawnSystemPrompt, spawnSystemPromptAppendix, messages, plan, toolProtocols, continuationNudge, backgroundNotices, runningBackgroundTasks, handoffNotice, scriptSteerNote, fixedSystemPrompt, fixedSessionContext } = params

  if (spawnSystemPrompt && opts.sessionRole !== 'subagent') {
    const base = spawnSystemPromptAppendix
      ? spawnSystemPrompt + '\n\n' + spawnSystemPromptAppendix
      : spawnSystemPrompt
    // D16: an explicitly pinned expert pack (the assistants) rides ON TOP of a
    // pinned override — the override carries the mechanics (protocol/tool
    // contract), the pack the identity. One assembly site, byte-stable per
    // (override, pack, catalogs): no clock, no DB, no per-turn value.
    const systemPrompt = opts.expert?.instructions
      ? `${base}\n\n${opts.expert.instructions}`
      : base
    // 子代理没有会话状态块（spawn prompt 自含全部机制），但早停守卫的续跑
    // 指令仍须落到线上（2026-10-08）：flag 经 spawn-manager 的 opts 展开继承，
    // stream-runner 的守卫对子代理照常开火——没有这里的最小 state block，
    // pendingEarlyStopNudge 会被 prepareLoopRequest 消费后无处着落，子代理的
    // 续跑退化成一次没有指令的裸重采样。块里只有这一节，单次请求，不落库。
      const spawnStateSections: string[] = []
      // 计划模式（2026-12-31）：子代理经 opts 展开继承只读门禁，提示也要同步
      // （否则它不知道工具为何被拦，会反复重试同一调用）。
      if (opts.planMode) spawnStateSections.push(PLAN_MODE_PROMPT_SECTION)
      // 工作模式（2027-01-01）：子代理经 opts 展开继承档位，口号段同步注入；
      // auto 返回 null（不落任何字节）。
      const spawnWorkModeSection = workModePromptSection(opts.workMode)
      if (spawnWorkModeSection) spawnStateSections.push(spawnWorkModeSection)
      if (continuationNudge) spawnStateSections.push(continuationNudgeSection(continuationNudge))
      return {
        systemPrompt,
        sessionContext: null,
        stateBlock: spawnStateSections.length > 0 ? `<session-state>\n${spawnStateSections.join('\n\n')}\n</session-state>` : null,
      }
  }

  const systemPrompt = fixedSystemPrompt !== undefined ? fixedSystemPrompt : await buildCorePrompt(opts, toolProtocols)
  const sessionContext = fixedSessionContext !== undefined ? fixedSessionContext : await buildSessionContext(opts)
  const stateBlock = await buildStateBlock({
    opts,
    messages,
    plan,
    continuationNudge,
    // backgroundNotices / handoffNotice 的转发（PLAN-extension-handoff 落地时
    // 顺手修正）：params 里有、engine 也传了，但这里从未解构转发——后台任务
    // 的 ## Background Tasks 节在 buildSystemPrompt 这条生产路径上自落库即死，
    // 只有直接调 buildStateBlock 的测试见过它。
    backgroundNotices,
    runningBackgroundTasks,
    handoffNotice,
    scriptSteerNote,
  })
  return { systemPrompt, sessionContext, stateBlock }
}

/**
 * The cached prefix: identity, environment, and the contracts that hold for
 * every request this app makes. Workspace/project standing context lives in
 * `buildSessionContext` (the leading transient message), NOT here — the system
 * prompt must stay byte-identical across workspaces so the tool schemas behind
 * it (DeepSeek serializes system → tools → messages) stay cached too. Nothing
 * here may read a clock or the live git snapshot — a value that moves per turn
 * belongs in buildStateBlock instead. The one sanctioned non-constant read is
 * the manual memory context (global, mtime-cached): its bytes only move when
 * the user actually edits MEMORY.md, which is exactly the moment ONE request
 * may re-bill the prefix.
 *
 * 2026-12-06: the project/workspace/verify sections moved out of the
 * `<session-state>` tail (the next turn replaces that position, so unchanged
 * standing text was re-billed every request — 44% of all missed prompt tokens).
 * They first landed here, but that made the system prompt workspace-dependent:
 * a `## Workspace` line (per-conversation minted path!) sat BEFORE the tool
 * protocols and contracts, so cross-workspace sessions could not share system
 * or tools. Since 2026-12-20 they ride the leading `<session-context>` message
 * instead (buildSessionContext): cached across turns (stable position/bytes),
 * but outside the system+tools prefix that is shared across workspaces.
 */
async function buildCorePrompt(opts: AgentEngineOptions, toolProtocols?: string): Promise<string> {
  const parts: string[] = []
  const { myName, soul, yourName, locale, platformInfo } = opts

  // ── Identity ────────────────────────────────────────────────────
  // An internal assistant pack (derived sessions such as the form and tool
  // assistants) REPLACES the basic persona: identity precedence is the whole
  // point of the pack. myName survives (it is context about the user, not the
  // assistant); soul/yourName do not.
  if (opts.expert) {
    parts.push(opts.expert.instructions)
    if (myName) parts.push(`The user's name is ${myName}.`)
  } else {
    const personaParts: string[] = []
    if (myName) personaParts.push(`The user's name is ${myName}.`)
    if (yourName) personaParts.push(`You are ${yourName}.`)
    if (soul) personaParts.push(soul)
    if (personaParts.length > 0) {
      parts.push('# Basic Persona & Identity')
      parts.push(personaParts.join('\n'))
    }
  }

  parts.push(buildEnvironmentSection(opts, { locale, platformInfo }))

  if (platformInfo?.platform === 'win32') parts.push(WINDOWS_SHELL_NOTES)

  // Standing project context (project / instructions / commands / workspace /
  // verify) is NOT here: it is workspace-dependent and is sent as the leading
  // `<session-context>` message instead (buildSessionContext). Keeping the
  // system prompt workspace-independent is what lets a same-toolset session in
  // another workspace reuse the system prompt AND the tool schemas behind it.

  // ── Local knowledge & memory: JIT 检索协议节（PLAN-memory-wiki M4，2026-10-25）──
  // 零数据、零时钟、零 per-conversation 值——取代 v1 的 Knowledge Base 提示节 +
  // Experience Index + Memory Context（Extracted/Recent）三处动态注入。记忆/
  // 经验/知识库/技能全文的唯一曝光面是检索工具；核心因此永久字节稳定，任何
  // 记忆落库都不再击穿在飞会话的前缀缓存（取代 2026-09-26 双钟 TTL 裁定）。
  parts.push(LOCAL_KNOWLEDGE_MEMORY_SECTION)

  // ── Manual memories（MEMORY.md）：唯一残余的动态节 ──
  // 用户手写 = 永远在场（≈ CLAUDE.md 的地位，2026-10-25 裁定）；字节仅在用户
  // 编辑时变化（mtime 缓存），对缓存契约天然成立。
  if (opts.memoryManager) {
    const manual = await opts.memoryManager.getManualMemoryContext()
    if (manual) parts.push(manual)
  }

  // ── Managed-tool appendix (renderer-provided; empty for the built-in manager) ──
  const toolAppendix = opts.toolManager?.getSystemPromptAppendix()
  if (toolAppendix) parts.push(toolAppendix)

  // ── Tool usage protocols (per-tool markdown from the enabled toolset) ──
  // Sits with the other tool-convention blocks and is static per toolset, so
  // the cached prefix only moves when the tool schemas move anyway.
  // ── Cross-tool batching rule (2026-10-29): static per toolset, so it never
  // moves the cached prefix; it sits immediately above the manuals it qualifies.
  parts.push(PARALLEL_CALLS_SECTION)

  if (toolProtocols) parts.push(toolProtocols)

  parts.push(ENGINEERING_WORKFLOW)
  parts.push(DELEGATION_AND_PLAN_SECTION)
  parts.push(SESSION_STATE_NOTICE)
  parts.push(TOOL_CALL_FORMAT)
  if (opts.earlyStopGuard) parts.push(TASK_COMPLETION_SENTINEL_SECTION)
  parts.push(COMPRESSED_TOOL_RESULTS)
  parts.push(CONTEXT_MANAGEMENT_NOTICE)
  parts.push(RENDER_REFERENCE)
  parts.push(HTML_VISUAL_AIDS)

  return parts.join('\n')
}

/** Environment shape — dirs, locale, platform, output budget. Deliberately clock-free. */
function buildEnvironmentSection(
  opts: AgentEngineOptions,
  { locale, platformInfo }: { locale?: 'zh' | 'en'; platformInfo?: AgentEngineOptions['platformInfo'] },
): string {
  const envParts: string[] = ['## System Info']
  if (platformInfo) {
    envParts.push(`- Operating System: ${platformInfo.platformName} ${platformInfo.release} (${platformInfo.arch})`)
  }
  if (locale) envParts.push(`- Language: ${locale === 'zh' ? 'Chinese (中文)' : 'English'} (${locale})`)
  const isWin = platformInfo?.platform === 'win32'
  const homePrefix = isWin ? '%USERPROFILE%' : '~'
  const sep = isWin ? '\\' : '/'
  envParts.push(`- Config Directory: ${homePrefix}${sep}.pulsemind`)
  envParts.push(`- Skills Directory: ${homePrefix}${sep}.pulsemind${sep}skills`)
  envParts.push(`- Your maximum output limit: ${opts.maxTokens} tokens per response. For large writes, split the content across multiple write calls.`)
  return ['# Running Environment', envParts.join('\n')].join('\n')
}

/**
 * The conversation's standing project context, in the cache-friendly order
 * (project → instructions → commands → workspace → verify). Reads ride the
 * existing TTLs (instructions 2s/workspace, verify per-workspace, settings
 * snapshot 2s), so this costs one disk pass per request, not one per section.
 * Git status is deliberately NOT here: it moves with every edit and stays in
 * the per-turn tail where a change costs only itself.
 *
 * Wrapped as a leading transient `<session-context>` message by
 * buildSessionContext — NOT part of the system prompt (workspace-dependent
 * bytes there would re-bill the tool schemas on cross-workspace requests).
 */
async function buildStandingSections(opts: AgentEngineOptions): Promise<string[]> {
  const sections: string[] = []
  const projectSection = buildProjectSection(opts.projectName, opts.projectOverview)
  if (projectSection) sections.push(projectSection)

  const instructions = await buildProjectInstructionsSection(opts)
  if (instructions) sections.push(instructions)

  if (opts.workspaceDir) {
    const commandsEnabled = await readProjectCommandsEnabled()
    if (commandsEnabled) {
      const commands = await buildProjectCommandsSection(opts.workspaceDir)
      if (commands) sections.push(commands)
    }
  }

  const workspace = buildWorkspaceSection(opts.workspaceDir, opts.workspaceDirs)
  if (workspace) sections.push(workspace)

  if (opts.workspaceDir) {
    const verify = await buildVerifySection(opts.workspaceDir)
    if (verify) sections.push(verify)
  }
  return sections
}

/**
 * Standing project/workspace context as a leading request-scoped message.
 * Position/bytes are stable across the conversation's turns (same TTL reads),
 * so after the first request the provider caches it with the history; it is
 * prepended to the wire messages AFTER compaction and never persisted, so
 * compaction can never summarize it away. Null when there is nothing standing.
 */
async function buildSessionContext(opts: AgentEngineOptions): Promise<string | null> {
  const sections = await buildStandingSections(opts)
  if (sections.length === 0) return null
  // Same delimiter hygiene as the state block: external bytes (project text,
  // AGENTS.md bodies, workspace paths) must not be able to close this wrapper
  // early and impersonate a different context block.
  const body = sections.join('\n\n')
    .replaceAll('<session-context>', '<session\\-context>')
    .replaceAll('</session-context>', '<\\/session-context>')
    .replaceAll('<session-state>', '<session\\-state>')
    .replaceAll('</session-state>', '<\\/session-state>')
  return `<session-context>\n${body}\n</session-context>`
}

/**
 * The per-turn tail. Sections are ordered by how often they change: git first,
 * the clock LAST. That order is load-bearing, not cosmetic — within a
 * tool loop the same block is re-sent on every iteration, and the cache can only
 * reuse it up to the first byte that differs, so the one field that always
 * changes (the time) must not sit in front of the ones that didn't. Anything
 * that does NOT move per turn belongs outside this block: manual memory rides
 * the cached system prompt, and the project/workspace/verify standing block
 * rides the leading `<session-context>` message (buildSessionContext) — both
 * positions survive between turns, unlike this tail, whose bytes are re-billed
 * whole on every request.
 */
/** Knowledge stats (raw/compiled counts + a wiki count) are read on EVERY
 *  tool-loop iteration just to render one summary line. 5s TTL: the line is an
 *  inventory hint, not a live counter — an import that lands mid-loop shows up
 *  on the next request past the window. Keyed by the manager instance
 *  (WeakMap), so tests that swap managers never share entries. */
const KNOWLEDGE_STATS_TTL_MS = 5_000
const knowledgeStatsCache = new WeakMap<object, Map<string, { at: number; stats: KnowledgeStats }>>()

async function readKnowledgeStatsCached(
  manager: NonNullable<AgentEngineOptions['knowledgeManager']>,
  baseId: string | undefined,
): Promise<KnowledgeStats> {
  const key = baseId ?? ''
  const now = Date.now()
  let perManager = knowledgeStatsCache.get(manager as object)
  const hit = perManager?.get(key)
  if (hit && now - hit.at < KNOWLEDGE_STATS_TTL_MS) return hit.stats
  const stats = await manager.getStats(baseId)
  if (!perManager) {
    perManager = new Map()
    knowledgeStatsCache.set(manager as object, perManager)
  }
  perManager.set(key, { at: now, stats })
  return stats
}

async function buildStateBlock(params: {
  opts: AgentEngineOptions
  messages: AgentMessage[]
  plan: Plan | null
  continuationNudge?: boolean | 'todoClose'
  backgroundNotices?: import('../../../shared/types/background-tasks').BackgroundNotice[]
  /** Still-running background tasks (PLAN-background-tasks E #3) — pid+name,
   *  liveness-checked against main's ownership table at build time; startedAt
   *  renders elapsed time so a stuck job is visible. Per-turn volatile like the
   *  notices: the model's pid memory is lossy (compaction/restart). */
  runningBackgroundTasks?: RunningBackgroundTask[]
  /** PLAN-extension-handoff M3：会话自浏览器扩展移交而来。提示不是工具下架
   *  （G20 缓存契约禁 availability 门控）——page_* 的 schema 照常在，模型调了
   *  会得到「没有连接的浏览器客户端」的裸错误；这行让它先知道。 */
  handoffNotice?: boolean
  /** `$`-pinned skill names for THIS turn ($-mention in the composer).
   *  Per-turn volatile — state block only, like summon. Null/empty elsewhere. */
  forcedSkills?: ReadonlyArray<string> | null
  /** 上回合的工具编排小结（engine/script-steering.ts）：一次性 per-turn
   *  volatile，铸于 prepareTurn、由本请求消费。 */
  scriptSteerNote?: string
}): Promise<string> {
  const { opts, plan, continuationNudge, backgroundNotices, runningBackgroundTasks, handoffNotice, forcedSkills, scriptSteerNote } = params
  const sections: string[] = []
  const isSubagent = opts.sessionRole === 'subagent'
  const role = isSubagent ? 'subagent' : opts.sessionRole === 'derived' || opts.systemPromptOverride ? 'derived' : 'main'
  sections.push(buildAgentRoleSection(role))

  // Git status — OFF unless the user turned the injection on in settings, and
  // skipped silently outside a repo. Sub-agents keep it when enabled (its TTL
  // cache already bounds the cost per worktree); high-cost parent-only scans
  // (knowledge stats, turn hints, page state, background process listing) are
  // skipped below so N concurrent sub-agents do not multiply host calls.
  if (opts.workspaceDir) {
    // A stale preload can leave getSettings undefined, and getHost() throws
    // synchronously when no host is installed (tests) — neither may take the
    // prompt down, so fall through to the default (off).
    const gitEnabled = await readGitInjectionEnabled()
    if (gitEnabled) {
      const gitCtx = await buildGitContext(opts.workspaceDir)
      if (gitCtx) sections.push(gitCtx)
    }
  }

  // 项目概述 / Project Instructions / Project Commands / Workspace / Verify
  // ride the leading `<session-context>` message (buildSessionContext), not
  // this per-turn tail (replaced by the next request) and not the system
  // prompt (shared across workspaces — workspace bytes there would re-bill
  // tools). Git status deliberately stays here: it moves with every edit, so
  // a change must cost only itself, not the prefix.

  const planSection = formatPlanForPrompt(plan)
  if (planSection) sections.push(planSection)

  // 计划模式（2026-12-31）：只读规划协议。逐回合开关 → 只能进 state block
  // （cached core prompt 不可破），clock 仍保持最后。
  if (opts.planMode) sections.push(PLAN_MODE_PROMPT_SECTION)

  // 工作模式（2027-01-01）：auto 无段（stateBlock 逐字节不变），quality/speed
  // 注入一句口号式引导。同属逐回合尾部，绝不进 cached core prompt。
  const workModeSection = workModePromptSection(opts.workMode)
  if (workModeSection) sections.push(workModeSection)

  // $-pinned skills ($-mention, 2026-11-08): per-turn volatile — right after
  // the plan section, before the page/hints. Turn-scoped, so it vanishes with
  // the turn.
  if (!isSubagent) {
    const forcedSkillsSection = formatForcedSkillsForPrompt(forcedSkills ?? null)
    if (forcedSkillsSection) sections.push(forcedSkillsSection)

    const pageSection = buildPageSection(resolvePageContext(opts))
    if (pageSection) sections.push(pageSection)

    const hints = await buildTurnHints(params)
    if (hints) sections.push(hints)
  }

  // K9 (PLAN-knowledge-base D9): the model gets ONE line saying the base is
  // non-empty — enough to know `knowledge_search` can pay off, without a
  // title index (ruled out). Counts only, inside the state block (the frozen
  // core already carries the static "look it up" hint), clock still last.
  if (opts.knowledgeManager && !isSubagent) {
    try {
      // G6: an @知识库 turn counts (and says) only its scope — the model must
      // know its retrieval is narrowed, not assume the whole base is empty.
      const scope = opts.knowledgeBaseScope
      const stats = await readKnowledgeStatsCached(opts.knowledgeManager, scope ? scope.id : undefined)
      if (stats.total > 0) {
        const prefix = scope ? `@${scope.name} · ` : ''
        sections.push(`## Knowledge Base\n- 知识库：${prefix}${stats.total} 个源（${stats.compiled} 已编译），wiki ${stats.wikiFileCount ?? 0} 页`)
      }
    } catch { /* stats unavailable — the section just stays out */ }
  }

  // Background-exit wake-ups (2026-10-28 后台任务唤醒): one-shot news from
  // main's process registry, drained by prepareLoopRequest at build time.
  // The clock keeps its last position either way.
  if (backgroundNotices && backgroundNotices.length > 0) {
    sections.push(buildBackgroundTasksSection(backgroundNotices))
  }

  if (runningBackgroundTasks && runningBackgroundTasks.length > 0) {
    sections.push(buildRunningBackgroundTasksSection(runningBackgroundTasks))
  }

  // 会话移交告知（PLAN-extension-handoff M3）：持久 flag（引擎生命周期内每回合
  // 都带），不是一次性 notice——page_* 在桌面端结构性不可用，晚一回合告知就晚
  // 一回合白调。
  if (handoffNotice && !isSubagent) {
    sections.push(
      '## Handoff\n- 本会话已从浏览器扩展转入桌面端：page_* 系列工具（page_get_content/page_click 等）不再可用。如需页面信息，请让用户粘贴内容或截图。'
    )
  }

  // 上回合工具编排小结（2026-12-08 首用成功率刀）：与 continuationNudge 同一
  // 位次纪律——last-but-clock，缺席时只有块尾重付；从不持久化、从不渲染。
  if (scriptSteerNote) sections.push(scriptSteerNote)

  // Continuation directive (2026-10-08 early-stop guard; 2026-11-12 todo
  // closure gate shares the slot): armed for exactly one request. Volatile by
  // nature — present only on nudge rounds — so it sits last-but-clock: when
  // absent, only the block tail re-bills. Never persisted, never rendered
  // (state-block contract).
  if (continuationNudge) sections.push(continuationNudgeSection(continuationNudge))

  sections.push(buildClockSection())

  // Delimiter hygiene (2026-10-24 harness review): every section interpolates
  // external bytes — page titles, project text, git paths, user-authored
  // AGENTS.md bodies — and none of them may be able to CLOSE this wrapper
  // early and keep writing as if it were environment state. SESSION_STATE_NOTICE
  // tells the model the LATEST block is authoritative, so a forged tail would
  // inherit that authority. Neutralize the literal tags anywhere in the body;
  // the escaped forms stay perfectly readable to the model.
  const body = sections.join('\n\n')
    .replaceAll('<session-state>', '<session\\-state>')
    .replaceAll('</session-state>', '<\\/session-state>')
  return `<session-state>\n${body}\n</session-state>`
}

function buildAgentRoleSection(role: 'main' | 'subagent' | 'derived'): string {
  if (role === 'subagent') {
    return '## Agent Role\n- You are a sub-agent (leaf execution unit).\n- Constraint: you cannot use spawn_agent / create_plan / advance_plan — those tools stay in your list but calling them fails with no side effects. Complete your assigned task and report back.'
  }
  if (role === 'derived') {
    return '## Agent Role\n- You are a derived internal session with a pinned task prompt.'
  }
  return '## Agent Role\n- You are the main agent. You may delegate with spawn_agent and own a plan DAG with create_plan / advance_plan.'
}

function buildWorkspaceSection(workspaceDir?: string, workspaceDirs?: string[]): string | null {
  if (!workspaceDir) return null
  // The Scratch line names this workspace, so it rides the leading
  // `<session-context>` message with the rest of the standing block; the spawn
  // env block carries the same rule for sub-agents (they get no state block).
  // Throwaway files under one dot-dir keep a project workspace — the user's
  // own files — unpolluted.
  // Multi-workspace project (2026-12-31): additional project workspaces ride
  // below the active one — relative paths and the shell stay anchored to
  // Workspace, while every listed dir is writable for the session.
  const extra = (workspaceDirs ?? []).filter((dir): dir is string => typeof dir === 'string' && dir.length > 0 && dir !== workspaceDir)
  const lines = ['## Workspace', `- Workspace: ${workspaceDir}`]
  if (extra.length > 0) {
    lines.push('- Additional workspaces of this project (use absolute paths; relative paths resolve in Workspace):')
    for (const dir of extra) lines.push(`  - ${dir}`)
  }
  lines.push(`- Scratch: ${workspaceDir}/.pulsemind/tmp — put throwaway/intermediate files here, never loose in the workspace root`)
  return lines.join('\n')
}

/** The `## Verify` standing-context section: the detected commands, one line, plus
 *  the one sentence ENGINEERING_WORKFLOW #2 assumes the model can look up.
 *  Returns null when detection finds nothing — the whole section stays out
 *  (an office session must not learn that verify machinery exists). */
async function buildVerifySection(workspaceDir: string): Promise<string | null> {
  const cmds = await detectVerifyCommands(workspaceDir)
  if (cmds.length === 0) return null
  return [
    '## Verify',
    `- Commands: ${cmds.map((c) => `\`${c}\``).join(' · ')}`,
    '- This workspace\'s own verification commands, detected from its manifests. After code changes, run the relevant one before claiming done; do not invent others.',
  ].join('\n')
}

function buildProjectSection(name?: string, overview?: string): string | null {
  if (!name && !overview) return null
  const lines = ['## Project']
  if (name) lines.push(`- Name: ${name}`)
  if (overview) lines.push(`- Overview: ${overview}`)
  return lines.join('\n')
}

/**
 * Cap on the injected Project Instructions body. It rides the leading
 * `<session-context>` message (cached with history after the first request),
 * but a pathological file would still bloat every request and push smaller
 * real prompts toward the window; the tail
 * beyond the cap is replaced by a pointer at the file, which the model can
 * `read` back. Exported so the sub-agent pass-through
 * (executors/spawn-tool.ts) caps identically.
 */
export const MAX_PROJECT_AGENTS_CHARS = 8_000

/**
 * The workspace-local conventions file — PulseMind's OWN namespace under
 * .pulsemind/ (the scratch dir's parent, already the app's own namespace in
 * every workspace). The preferred write surface for PulseMind-specific
 * conventions: a root AGENTS.md is shared with every other coding tool that
 * reads the repo, so PulseMind-rulings land here (the root file is still read
 * as a fallback source — see readProjectInstructions, 2026-10-28).
 */
export function projectAgentsPath(workspaceDir: string): string {
  return `${workspaceDir}/.pulsemind/AGENTS.md`
}

/**
 * The workspace-root AGENTS.md — the cross-tool conventions file every major
 * coding agent reads. Fallback source when .pulsemind/AGENTS.md is absent
 * (2026-10-28). Its body IS injected as standing instructions, so it shares
 * the instructions-file identity below (sub-agents may not write it), but
 * since the approval hold came off (user 2026-11-19 「放开改AGENTS.md的权限」)
 * the main agent writes it like any workspace file — the prompt teaching
 * routes PulseMind-specific conventions to projectAgentsPath and reserves
 * this file for tool-neutral rules the user asks for.
 */
export function rootAgentsPath(workspaceDir: string): string {
  return `${workspaceDir}/AGENTS.md`
}

/**
 * Whether a model-supplied file_path names a project instructions file —
 * .pulsemind/AGENTS.md (PulseMind's own) or the workspace-root AGENTS.md
 * whose body is injected as the fallback source. Since 2026-11-19 the
 * predicate feeds ONE consumer: ExecutionFlow.partitionWrites' sub-agent arm
 * (an unattended run has nobody to review an instructions rewrite, so it
 * settles as a flat rejection). The interactive hold that used to sit on
 * these paths at every approval level (2026-10-27) is gone — the main agent
 * writes them like any workspace file, gated only by the session's approval
 * mode. Resolution rides resolveToolFilePath (the executor's own spelling)
 * and the comparison normalizes separators, so `\.pulsemind\…` matches on
 * Windows too. A `~`-spelled path never matches (the read gate's same
 * deliberate gap).
 */
export function isProjectInstructionsPath(filePath: string, workspaceDir?: string): boolean {
  if (!workspaceDir) return false
  const raw = filePath.trim()
  if (!raw) return false
  const norm = (p: string): string => p.replace(/\\/g, '/')
  const target = norm(resolveToolFilePath(raw, workspaceDir))
  return target === norm(projectAgentsPath(workspaceDir)) || target === norm(rootAgentsPath(workspaceDir))
}

// ── repo-root discovery (the root AGENTS.md fallback's third candidate) ──

/** Ancestor levels the `.git` walk visits before giving up. High enough for
 *  any realistic monorepo nesting, low enough that a workspace under a deep
 *  home directory cannot wander toward `/`. */
const REPO_ROOT_WALK_LIMIT = 8

/** Discovery results older than this re-walk (verify-loop's TTL pattern):
 *  buildStateBlock runs on EVERY tool-loop iteration, so an uncached walk
 *  here would multiply by the iteration count. Negative results (no repo —
 *  the minted-scratch case) are cached too; that is the common case. */
export const PROJECT_ROOT_CACHE_TTL_MS = 10 * 60_000

const repoRootCache = new Map<string, { at: number; root: string | null }>()

/** The instructions body itself (candidate reads + cap) is cached per
 *  workspace for the same reason as the walk: this section rebuilds on EVERY
 *  tool-loop iteration, and without the cache each iteration pays two host
 *  reads (the .pulsemind candidate and the shared root one). 2s keeps a
 *  mid-loop edit landing on the next request in practice while collapsing a
 *  burst of iterations into one read. Absent (the minted-scratch case) is
 *  cached too; the entry stores the host identity so a swapped host (tests,
 *  re-mount) never serves another host's bytes. */
const PROJECT_INSTRUCTIONS_CACHE_TTL_MS = 2_000
const instructionsCache = new Map<string, { at: number; host: unknown; read: ProjectInstructionsRead }>()

/** `getSettings()` snapshot for the two state-block flags (git injection /
 *  project commands). Fixing this to ONE read per window also keeps the two
 *  consumers consistent within a build (they used to be two independent IPC
 *  round-trips carrying the whole settings object). 2s: a toggle lands on the
 *  next request in practice. */
const SETTINGS_SNAPSHOT_TTL_MS = 2_000
let settingsSnapshotCache: { at: number; host: unknown; settings: { git?: { contextInjection?: boolean }; commands?: { projectInjection?: boolean } } | null } | null = null

/** Test reset hook — the module caches must not leak a fixture workspace into
 *  the next test (resetVerifyCommandsCache precedent). Clears the git-root
 *  walk, the per-workspace instructions body cache and the settings snapshot;
 *  one build reads all three. */
export function resetProjectInstructionsRootCache(): void {
  repoRootCache.clear()
  instructionsCache.clear()
  settingsSnapshotCache = null
}

/**
 * The nearest ancestor of workspaceDir containing a `.git` marker (directory
 * or worktree file), or null. Pure fs stats through the host — no git
 * process spawn on the request path. Cached per workspaceDir.
 */
async function discoverGitRoot(workspaceDir: string): Promise<string | null> {
  const now = Date.now()
  const hit = repoRootCache.get(workspaceDir)
  if (hit && now - hit.at < PROJECT_ROOT_CACHE_TTL_MS) return hit.root
  let root: string | null = null
  let dir = workspaceDir
  for (let i = 0; i < REPO_ROOT_WALK_LIMIT; i++) {
    try {
      if (await getHost().getFileStat(`${dir}/.git`)) { root = dir; break }
    } catch { /* stat failure = not a marker here; keep walking */ }
    const parent = dir.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]*$/, '')
    if (!parent || parent === dir) break
    dir = parent
  }
  repoRootCache.set(workspaceDir, { at: now, root })
  return root
}

export interface ProjectInstructionsRead {
  body: string
  /** Absolute path of the file the body came from; null when none was found. */
  path: string | null
  /** 'project' = PulseMind's own .pulsemind/AGENTS.md; 'root' = the shared
   *  workspace-root / repo-root AGENTS.md. */
  source: 'project' | 'root' | null
}

async function readInstructionsFile(path: string): Promise<string> {
  try { return ((await getHost().readFile(path)) ?? '').trim() } catch { return '' }
}

function capInstructionsBody(body: string, path: string): string {
  if (body.length <= MAX_PROJECT_AGENTS_CHARS) return body
  return body.slice(0, MAX_PROJECT_AGENTS_CHARS) +
    `\n\n(The file exceeds ${MAX_PROJECT_AGENTS_CHARS} chars; the rest is not shown — \`read\` ${path} if you need it.)`
}

/**
 * Read + normalize the project-instructions body, first candidate with
 * non-whitespace content wins:
 *   1. .pulsemind/AGENTS.md — PulseMind's own file, the only write surface;
 *   2. <workspaceDir>/AGENTS.md — the shared cross-tool file at the
 *      workspace root (the workspace IS the repo root for most projects);
 *   3. <gitRoot>/AGENTS.md — a workspace nested INSIDE a repo reads the
 *      repo root's shared file (discovery is TTL-cached, negative too).
 * Each candidate is read from disk at point of use — an edit lands on the
 * next request with no registration step (freshSkillDefinition philosophy);
 * only the git-root WALK is cached, since it costs stats per ancestor.
 */
export async function readProjectInstructions(workspaceDir: string): Promise<ProjectInstructionsRead> {
  // Host identity guards the cache across host swaps; with no host installed
  // the candidate reads fail anyway, so nothing is cached in that state.
  let host: ReturnType<typeof getHost> | null = null
  try { host = getHost() } catch { host = null }
  const now = Date.now()
  const hit = host ? instructionsCache.get(workspaceDir) : undefined
  if (host && hit && hit.host === host && now - hit.at < PROJECT_INSTRUCTIONS_CACHE_TTL_MS) return hit.read

  let read: ProjectInstructionsRead = { body: '', path: null, source: null }
  const projectPath = projectAgentsPath(workspaceDir)
  const projectBody = await readInstructionsFile(projectPath)
  if (projectBody) {
    read = { body: capInstructionsBody(projectBody, projectPath), path: projectPath, source: 'project' }
  } else {
    const rootPath = rootAgentsPath(workspaceDir)
    const rootBody = await readInstructionsFile(rootPath)
    if (rootBody) {
      read = { body: capInstructionsBody(rootBody, rootPath), path: rootPath, source: 'root' }
    } else {
      const gitRoot = await discoverGitRoot(workspaceDir)
      if (gitRoot && gitRoot !== workspaceDir) {
        const repoPath = `${gitRoot}/AGENTS.md`
        const repoBody = await readInstructionsFile(repoPath)
        if (repoBody) read = { body: capInstructionsBody(repoBody, repoPath), path: repoPath, source: 'root' }
      }
    }
  }
  if (host) instructionsCache.set(workspaceDir, { at: Date.now(), host, read })
  return read
}

/**
 * Body-only wrapper (spawn pass-through shape): the content is what a
 * sub-agent needs; provenance lives in the standing block's section header.
 */
export async function readProjectInstructionsBody(workspaceDir: string): Promise<string> {
  return (await readProjectInstructions(workspaceDir)).body
}

/**
 * The main agent's `## Project Instructions` standing-context section (leading
 * `<session-context>` message, 2026-12-20). Full file
 * when present (PulseMind's own, else the shared root AGENTS.md as fallback);
 * otherwise a one-line empty-state pointer — but ONLY for project-bound
 * conversations (opts.projectName): the pointer teaches the write path, and
 * a plain chat's minted scratch workspace has no conventions to record, so
 * it gets nothing at all.
 */
async function buildProjectInstructionsSection(opts: AgentEngineOptions): Promise<string | null> {
  if (!opts.workspaceDir) return null
  const read = await readProjectInstructions(opts.workspaceDir)
  if (read.body && read.path) {
    if (read.source === 'root') {
      return [
        '## Project Instructions',
        `Standing instructions for this project, from ${read.path} — the repo's shared AGENTS.md, also read by other coding tools. Follow it for work in this workspace. PulseMind-specific conventions belong in ${projectAgentsPath(opts.workspaceDir)} — record them there when the user states one; edit this shared file only for tool-neutral rules the user asks to change.`,
        read.body,
      ].join('\n')
    }
    return [
      '## Project Instructions',
      `Standing instructions for this project, from ${projectAgentsPath(opts.workspaceDir)}. Follow them for work in this workspace. The file is user-authored: when updating it, never delete or reword existing lines — append; a rewording happens only when the user explicitly asks for it.`,
      read.body,
    ].join('\n')
  }
  if (opts.projectName) {
    return [
      '## Project Instructions',
      `- This project has no .pulsemind/AGENTS.md yet — its standing-instructions file (${projectAgentsPath(opts.workspaceDir)}). When the user states a durable, reusable convention for this project (tone, structure, naming, data rules), record it there directly and say what you wrote.`,
    ].join('\n')
  }
  return null
}

/**
 * Whether git-context injection is on. OPT-IN: only an explicit `true` enables
 * it, and a missing or unreadable settings value falls back to OFF
 * (fail-closed) — a stale preload must not silently start shipping the user's
 * repo state to the model.
 *
 * Default-off is the 2026-09-21 ruling. The same field is normalized by
 * `readGitSettings` in src/main/storage/settings-store.ts (the source of truth,
 * written by the toggle in DataRuntimeSettings); keep the three in step.
 */
async function readStateBlockSettings(): Promise<{ git?: { contextInjection?: boolean }; commands?: { projectInjection?: boolean } } | null> {
  const host = getHost()
  const now = Date.now()
  const hit = settingsSnapshotCache
  if (hit && hit.host === host && now - hit.at < SETTINGS_SNAPSHOT_TTL_MS) return hit.settings
  const settings = (await host.getSettings()) as { git?: { contextInjection?: boolean }; commands?: { projectInjection?: boolean } } | null
  settingsSnapshotCache = { at: now, host, settings: settings ?? null }
  return settingsSnapshotCache.settings
}

async function readGitInjectionEnabled(): Promise<boolean> {
  try {
    const settings = await readStateBlockSettings()
    return settings?.git?.contextInjection === true
  } catch {
    return false
  }
}

/**
 * Whether project-command injection is on. OPT-IN with the exact fail-closed
 * shape of readGitInjectionEnabled above (PLAN-coding-contract P1 #22): only
 * an explicit `true` enables it, and a missing or unreadable value — or a
 * stale preload without the field — falls back to OFF. The normalization
 * source of truth is `readCommandsSettings` in settings-store.ts; keep the
 * three (store, toggle, here) in step.
 */
async function readProjectCommandsEnabled(): Promise<boolean> {
  try {
    const settings = await readStateBlockSettings()
    return settings?.commands?.projectInjection === true
  } catch {
    return false
  }
}

/** Cap on command names per source — the section is a hint, not a menu. */
const MAX_PROJECT_COMMANDS = 30

function parsePackageScripts(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as { scripts?: Record<string, string> }
    return Object.keys(parsed.scripts ?? {}).filter((n) => /^[A-Za-z0-9@/:._-]+$/.test(n)).slice(0, MAX_PROJECT_COMMANDS)
  } catch {
    return []
  }
}

/** [project.scripts] entry names, best-effort — a regex walk, not a TOML
 *  parser; anything it cannot see simply stays out. */
function parsePyprojectScripts(toml: string): string[] {
  const out: string[] = []
  let inScripts = false
  for (const raw of toml.split('\n')) {
    const line = raw.trim()
    const table = line.match(/^\[(.*)\]$/)
    if (table) { inScripts = table[1] === 'project.scripts'; continue }
    if (!inScripts) continue
    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=/)
    if (kv) { out.push(kv[1]); if (out.length >= MAX_PROJECT_COMMANDS) break }
  }
  return out
}

/** Makefile targets, best-effort: a line that looks like `name:` at column 0.
 *  Dot-prefixed special targets (.PHONY) never match; variable-expanded or
 *  pattern targets are exactly the "not guaranteed" part of the contract. */
function parseMakefileTargets(makefile: string): string[] {
  const out: string[] = []
  for (const raw of makefile.split('\n')) {
    const m = raw.match(/^([a-zA-Z0-9][a-zA-Z0-9_.-]*)\s*:/)
    if (m && !out.includes(m[1])) {
      out.push(m[1])
      if (out.length >= MAX_PROJECT_COMMANDS) break
    }
  }
  return out
}

async function buildProjectCommandsSection(workspaceDir: string): Promise<string | null> {
  const read = async (name: string): Promise<string | null> => {
    try {
      return await getHost().readFile(`${workspaceDir}/${name}`)
    } catch {
      return null
    }
  }
  const groups: string[] = []
  const pkg = await read('package.json')
  if (pkg) {
    const names = parsePackageScripts(pkg)
    if (names.length > 0) groups.push(`- npm scripts: ${names.map((n) => `\`npm run ${n}\``).join(', ')}`)
  }
  const pyproject = await read('pyproject.toml')
  if (pyproject) {
    const names = parsePyprojectScripts(pyproject)
    if (names.length > 0) groups.push(`- pyproject scripts: ${names.map((n) => `\`${n}\``).join(', ')}`)
  }
  const makefile = await read('Makefile')
  if (makefile) {
    const names = parseMakefileTargets(makefile)
    if (names.length > 0) groups.push(`- make targets (best-effort): ${names.map((n) => `\`make ${n}\``).join(', ')}`)
  }
  if (groups.length === 0) return null
  return [
    '## Project Commands',
    'Command names this project already defines — read from package.json / pyproject.toml / Makefile, listed as strings only, none executed here. Prefer these for building, testing or linting over inventing your own.',
    ...groups,
  ].join('\n')
}

function buildClockSection(): string {
  const ts = new Date()
  const date = `${ts.getFullYear()}-${String(ts.getMonth() + 1).padStart(2, '0')}-${String(ts.getDate()).padStart(2, '0')}`
  const time = `${String(ts.getHours()).padStart(2, '0')}:${String(ts.getMinutes()).padStart(2, '0')}`
  return `## Current Date\n- Date: ${date} ${time} ${Intl.DateTimeFormat().resolvedOptions().timeZone}`
}

/** The `## Background Tasks` wake-up section (2026-10-28). Exported pure for
 *  the format pins; prepareLoopRequest drains the engine's queue into the
 *  param, so a notice renders EXACTLY ONCE — the state block is never
 *  persisted, and exec_logs remains the full-output channel if the model
 *  misses the pointer. */
/** Per-notice detail budget in the state block: the synthetic wake-up turn
 *  carries the whole report, this section is the in-turn channel and must be
 *  large enough to hold a real review report (observed 2027-01-02: 400 chars
 *  cut a 2.8k-char report down before the model ever saw it). */
export const BACKGROUND_NOTICE_DETAIL_MAX = 4_000

export function buildBackgroundTasksSection(notices: BackgroundNotice[]): string {
  const lines = notices.slice(0, 10).map((n) => {
    if (n.kind === 'subagent' || n.kind === 'plan') {
      const label = n.kind === 'plan' ? 'Background plan' : 'Background sub-agent'
      const title = n.title ? ` \`${n.title.slice(0, 80)}\`` : ''
      const status = n.status || 'completed'
      const detail = n.detail ? ` ${n.detail.slice(0, BACKGROUND_NOTICE_DETAIL_MAX)}` : ''
      const agentId = n.agentId ? ` agentId=${n.agentId}` : ''
      const followUp = n.kind === 'subagent' && n.agentId && status === 'completed'
        ? ` Continue it with spawn_agent { agentId: "${n.agentId}" } if a follow-up is needed.`
        : ''
      const next = status === 'completed'
        ? `Report the result to the user in your own words; do not re-run it.${followUp}`
        : status === 'needs_decision'
          ? 'A decision or retry is needed — inspect the plan and respond.'
          : status === 'interrupted'
            ? 'It was interrupted by an app restart and cannot resume; tell the user what was lost.'
            : 'Check what went wrong and decide whether to retry.'
      return `- ${label}${title} (id=${n.id ?? '?'}${agentId}) status=${status}.${detail} ${next}`
    }
    // 任务名（PLAN-background-tasks D）：台账带来的命令首行——模型不用再从
    // 会话里回忆 pid 对应哪条命令。截断到 80 列防超长命令撑爆 state block。
    const name = typeof n.command === 'string' && n.command.trim()
      ? ` \`${n.command.trim().split('\n', 1)[0].slice(0, 80)}\``
      : ''
    return `- Background task${name} pid=${n.pid} finished (${n.code === null ? 'killed by a signal' : `exit code ${n.code}`}). Read its final output with exec_logs(pid=${n.pid})${n.code === 0 ? '' : ' and check what went wrong before continuing'}.`
  })
  return ['## Background Tasks', 'These background tasks finished since your last turn — you did not need to poll for them:', ...lines].join('\n')
}

/** The still-running half (PLAN-background-tasks E #3): the model's pid memory
 *  is lossy by design (compaction, restart), so the live set re-renders EVERY
 *  turn while anything runs. startedAt renders elapsed wall clock (a long
 *  elapsed time is the signal to inspect logs or stop a stuck job). Exported
 *  pure for the format pins; `now` is injectable for deterministic tests. */
export function buildRunningBackgroundTasksSection(
  tasks: RunningBackgroundTask[],
  now = Date.now(),
): string {
  const lines = tasks.slice(0, 12).map((t) => {
    const elapsed = typeof t.startedAt === 'number' && Number.isFinite(t.startedAt)
      ? ` · running ${formatBackgroundDuration(Math.max(0, now - t.startedAt))}`
      : ''
    if ('kind' in t && t.kind === 'agent') {
      const progress = t.progress ? ` · ${t.progress.slice(0, 120)}` : ''
      const agentId = t.agentId ? ` agentId=${t.agentId}` : ''
      return `- ${t.taskKind} \`${t.title.slice(0, 80)}\` (id=${t.id}${agentId}) status=${t.status}${elapsed}${progress} — still running in the background; you will be notified when it finishes. Do not re-dispatch or assume its outcome.`
    }
    return `- pid=${t.pid} \`${t.name.slice(0, 80)}\`${elapsed} — still running; read progress with exec_logs(pid=${t.pid}), stop with exec_kill(pid=${t.pid}). The full list (incl. ended ones) is one exec_list call away.`
  })
  return ['## Background Tasks (running)', 'These background tasks are STILL RUNNING — the user may be waiting on them; do not assume their outcome. If one has run much longer than expected, check its log or stop it rather than leaving a stuck job unattended:', ...lines].join('\n')
}

/** Which page this turn is about, two sources with a fixed precedence
 *  (2026-11-04): a client-pushed `pageContext` (the browser extension sent its
 *  own tab with the message) is the user's explicit context and wins; the
 *  provider is the desktop session's own built-in browser, consulted live at
 *  build time. A provider that throws or returns null is simply "no page" —
 *  the state block must never take a request down over a browsing detail. */
function resolvePageContext(opts: AgentEngineOptions): AgentEngineOptions['pageContext'] {
  if (opts.pageContext) return opts.pageContext
  if (!opts.pageContextProvider) return undefined
  try {
    return opts.pageContextProvider() ?? undefined
  } catch {
    return undefined
  }
}

/** The state block rebuilds on every tool-loop iteration, so the section is
 *  capped: a `data:`/`blob:` URL or a pathological title must not be re-sent
 *  once per iteration. Two values, no content — reading the page is a tool
 *  call by design. */
const PAGE_URL_MAX_CHARS = 300
const PAGE_TITLE_MAX_CHARS = 120

function clipForPrompt(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function buildPageSection(pageContext?: AgentEngineOptions['pageContext']): string | null {
  if (!pageContext?.url && !pageContext?.title) return null
  const lines = ['## Current Page']
  if (pageContext.title) lines.push(`- Title: ${clipForPrompt(pageContext.title, PAGE_TITLE_MAX_CHARS)}`)
  if (pageContext.url) lines.push(`- URL: ${clipForPrompt(pageContext.url, PAGE_URL_MAX_CHARS)}`)
  // The hint names the tool family that can actually reach the page: `page_*`
  // only exists while a browser-extension client is bound (an app-pane session
  // has none of them in its toolset), while `browser` drives both backends —
  // including the app-view tabs listed here.
  lines.push(
    pageContext.source === 'builtin'
      ? "This conversation's built-in browser has this page open. Read it with the `browser` tool (lazy: pick_tool it first, then call — agent.browsers.tabs.list() → tab.domSnapshot()); do not assume its content from the URL alone."
      : 'The user is looking at this page right now. Read or act on it with the `page_*` tools; do not assume its content from the URL alone.',
  )
  return lines.join('\n')
}

/** Last user message text — the input both keyword matchers read. */
function latestUserText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue
    for (const block of messages[i].contentBlocks) {
      if (block.type === 'text') return (block as TextBlock).text
    }
  }
  return ''
}

/**
 * Per-turn capability hints. These used to be appended to the last user message
 * in the API copy, which mutated a message inside the cached history and silently
 * vanished once a tool result added a text-less user message ahead of it. They now
 * ride the state block, so the user's own message stays pristine.
 */
async function buildTurnHints(params: {
  opts: AgentEngineOptions
  messages: AgentMessage[]
}): Promise<string | null> {
  const { opts, messages } = params
  const userText = latestUserText(messages)
  if (!userText) return null

  // 经验 hint v2 回归（PLAN-capability-followups E6，对齐 skill 触发）：aliases
  // 关键词命中 + hint 内联全文；与 recall 彻底隔离（读取不经检索）。
  const blocks: string[] = []
  const skills = matchSkills(userText, opts)
  if (skills) blocks.push(skills)
  const experiences = await matchExperiences(userText, opts.memoryManager)
  if (experiences) blocks.push(experiences)
  return blocks.length > 0 ? blocks.join('\n\n') : null
}

/** Keyword auto-trigger for skills (reads the shared prefs cache). */
function matchSkills(userText: string, opts: AgentEngineOptions): string | null {
  const prefs = getCachedSkillPrefs()
  const skillKeywords = prefs.skillKeywords || {}
  const enabledSkills = opts.skillManager?.getEnabledSkills() || []
  if (Object.keys(skillKeywords).length === 0 || enabledSkills.length === 0) return null

  const lowered = userText.toLowerCase()
  const matched: { name: string; description: string }[] = []
  for (const [skillName, keywords] of Object.entries(skillKeywords)) {
    if (!keywords.some((kw) => lowered.includes(kw.toLowerCase()))) continue
    const skill = enabledSkills.find((s) => s.definition.name === skillName)
    if (skill) matched.push({ name: skill.definition.name, description: skill.definition.description })
  }
  if (matched.length === 0) return null
  return '[Possible skills: <skills>' +
    matched.map((s) => `<skill><name>${s.name}</name><description>${s.description}</description></skill>`).join('') +
    '</skills>]'
}


/** 经验 hint v3（2026-12-20）：title/alias/summary/正文标题匹配（不再只认 alias），
 *  命中后只发紧凑 hint（title + maturity + summary + pick_skill 指针），全文由
 *  pick_skill 按需拉取——旧实现每轮工具循环都内联整篇 body，重复付全文 token。
 *  与 recall 彻底隔离（E7 收窄：列表召回排除 experience）。缓存 60s TTL。 */
const EXP_HINT_CACHE_TTL_MS = 60_000
let expHintCache: { at: number; pages: ExperienceHintRecord[] } | null = null

const EXP_HINT_MAX = 3

async function matchExperiences(
  userText: string,
  memoryManager?: AgentEngineOptions['memoryManager'],
): Promise<string | null> {
  if (!memoryManager) return null
  const now = Date.now()
  if (!expHintCache || now - expHintCache.at >= EXP_HINT_CACHE_TTL_MS) {
    try {
      // 经验真源是磁盘 EXPERIENCE.md（2026-11-12 经验 SKILL 化）：走 listExperienceFiles。
      // 仍从 memory_pages 取的话，n7 摘掉 body 列之后这里会拿到一片空正文。
      const all = await getHost().listExperienceFiles()
      expHintCache = {
        at: now,
        // 停用的经验不进提示（matchSkills 只看 getEnabledSkills 的同款语义）；只有显式 false 才算停用；
        // 退役页同排除（园丁判它过时）
        pages: all.filter((p) => isLivePage(p) && p.enabled !== false).map((p) => ({
          id: p.id,
          title: p.title,
          summary: p.summary,
          body: p.body,
          aliases: p.aliases,
          maturity: p.maturity,
        })),
      }
    } catch {
      return null
    }
  }
  if (expHintCache.pages.length === 0) return null
  const matched = matchExperienceHints(userText, expHintCache.pages, EXP_HINT_MAX)
  if (matched.length === 0) return null
  return formatExperienceHints(matched)
}

/**
 * Snapshot a git status summary for the given cwd. Returns null when not a repo
 * (silent skip).
 *
 * ONE git call, deliberately. This runs on EVERY tool-loop iteration of a turn
 * (AgentEngine.prepareLoopRequest → buildSystemPrompt → buildStateBlock), so
 * each call here is multiplied by the iteration count, not the turn count —
 * measured at ~10ms/iteration on this machine. A `rev-parse
 * --is-inside-work-tree` precheck used to guard the `status` call, but it was
 * pure waste: `status` already reports `isRepo`, and the main-process
 * `gitStatus` returns `{ isRepo: false }` (not an error) for a non-repo cwd, so
 * both the non-repo and the failure paths land on the same `return null` below.
 *
 * Do NOT reintroduce a probe call before this one. tests/git-context.test.ts
 * pins the call count.
 */
/** Per-list cap on git-context file entries (2026-10-24 harness review): the
 *  state block is re-sent whole on every request, and git runs
 *  `--untracked-files=all` — a workspace without node_modules/dist ignored
 *  would otherwise ride tens of thousands of file lines into every iteration
 *  of a tool loop. Same shape as MAX_PROJECT_COMMANDS: head + a count pointer.
 *  The FULL counts stay in each header line, so nothing is hidden. */
const MAX_GIT_LIST_ENTRIES = 50

function gitListLines(label: string, files: string[]): string[] {
  if (files.length === 0) return []
  const shown = files.slice(0, MAX_GIT_LIST_ENTRIES).map((f) => `  ${f}`)
  const more = files.length > MAX_GIT_LIST_ENTRIES
    ? [`  … +${files.length - MAX_GIT_LIST_ENTRIES} more (use git to list)`]
    : []
  return [`${label} (${files.length}):`, ...shown, ...more]
}

/** Git status is the single most expensive state-block section (one
 *  subprocess; measured ~22ms on this machine) and the section rebuilds on
 *  EVERY tool-loop iteration. Branch/index state does not move between two
 *  iterations of the same turn, so the RENDERED section is cached per cwd for
 *  a short window. Non-repo/failure results cache as null too — a workspace
 *  without a repo must not spawn `git status` twice per second either. The
 *  entry stores the host identity so a swapped host never serves another
 *  host's repo state. */
export const GIT_CONTEXT_CACHE_TTL_MS = 3_000
const gitContextCache = new Map<string, { at: number; host: unknown; section: string | null }>()

/** Test reset hook (resetProjectInstructionsRootCache precedent). */
export function resetGitContextCache(): void {
  gitContextCache.clear()
}

async function buildGitContext(cwd: string): Promise<string | null> {
  let host: ReturnType<typeof getHost> | null = null
  try { host = getHost() } catch { host = null }
  const now = Date.now()
  const hit = host ? gitContextCache.get(cwd) : undefined
  if (host && hit && hit.host === host && now - hit.at < GIT_CONTEXT_CACHE_TTL_MS) return hit.section

  let section: string | null = null
  try {
    const status = await getHost().gitInvoke({ action: 'status', cwd })
    if (status.ok) {
      const d = status.data as GitStatusInfo
      if (d.isRepo) {
        const lines = ['--- Git Context ---', `Repo: ${cwd} (branch: ${d.branch ?? 'detached'})`, `Ahead: ${d.ahead} | Behind: ${d.behind}`]
        lines.push(...gitListLines('Staged', d.staged))
        lines.push(...gitListLines('Unstaged', d.unstaged))
        lines.push(...gitListLines('Untracked', d.untracked))
        lines.push(...gitListLines('Conflicts', d.conflict))
        lines.push('--- End Git Context ---')
        section = lines.join('\n')
      }
    }
  } catch {
    section = null
  }
  if (host) gitContextCache.set(cwd, { at: Date.now(), host, section })
  return section
}

/**
 * Coding behaviour contract (2026-09-27, PLAN-coding-contract P0-1). Lives in
 * the FROZEN CORE on purpose: it never varies per turn, per workspace or per
 * conversation, so it rides the cached prefix. Never read a value that can
 * change while the app runs from here — that is what buildStateBlock is for.
 * Do not make it conditional on the enabled toolset either: toggling `edit`
 * off would fork the shared trunk (see engine/tool-collection.ts, the
 * gated-manual ruling). Exported so the spawn path (executors/spawn-tool.ts)
 * hangs the same contract on sub-agent prompts — sub-agents do the coding and
 * must answer to the same rules; their prompts are per-session, so there the
 * append costs no shared cache bytes.
 */
/** JIT 检索协议节（PLAN-memory-wiki M4，2026-10-25）——零数据、字节恒定。
 *  红线：本节不得携带任何运行时数据/时钟/会话值（buildCorePrompt 纪律）。 */
const LOCAL_KNOWLEDGE_MEMORY_SECTION = `## Local Knowledge & Memory

Everything local is reachable through ONE retrieval tool, and NONE of it is injected into your context:

- **recall** — one federated search across the memory wiki (the user's preferences, decisions, facts), past conversation records, and the knowledge base (compiled wiki + raw documents). [knowledge] hits carry the absolute md path — open the full document with **read**.
- **pick_skill** — installed skill full texts AND experiences: playbooks distilled from this user's past conversations. recall does NOT return experiences; pick_skill (by intent, or by an experience's title/alias) is the only way to pull one deliberately. A \`[Possible experiences: …]\` hint in the turn context means some were already matched for you.

On every task-bearing turn (not small talk), recall BEFORE acting: standing preferences, past decisions, related past work and compiled docs all surface in one query; for a reusable playbook, pick_skill by intent. One cheap retrieval beats redoing a solved problem or violating a standing preference. If recall returns nothing, retry once with different keywords before concluding the store has nothing.`

export const ENGINEERING_WORKFLOW = `\
## Engineering Workflow

These hold on every code change, in every turn.

1. Read before you write. Only a \`read\` of the file in this session counts as having read it — a path seen only in \`list_dir\`, in \`search\` output, or in an earlier turn does not. \`edit\`'s \`old_str\` must be copied from bytes you just read, never reconstructed from memory. Enforced: \`edit\` on any file, and \`write\` replacing an existing file, are rejected until a \`read\` or your own \`write\` has touched that path this session, and re-rejected if the file changed on disk after that read — when rejected, read the file and retry.
2. Verify before you claim done. An edit succeeding is not the change working. After editing, run the command this workspace already uses for building, testing or linting (check \`package.json\` scripts, \`Makefile\`, \`pyproject.toml\`, \`Cargo.toml\`). If none exists, say so — never invent one. Paste failures verbatim, fix, and re-run. If you could not run anything, state exactly what is unverified; never imply a check happened.
3. Never invent an API. Do not call a function, import a module, pass a flag, or cite a config key that you have not seen in this workspace or in a tool result during this session. Confirm it first (\`search\` the dependency's source or types, \`webfetch\` the docs) or ask. A plausible-looking guess is still a guess — never present one as fact.
4. Match the code around you. Follow the existing naming, error handling and comment style. Do not reformat, reorder or rename lines you were not asked to touch, and do not silently expand scope.`

const WINDOWS_SHELL_NOTES = `\
## Windows Shell Notes
- Commands run in Windows PowerShell 5.x via \`powershell.exe\`.
- Many Unix command aliases ARE available: \`ls\`, \`cat\`, \`pwd\`, \`cp\`, \`mv\`, \`rm\`, \`mkdir\`, \`echo\`, \`dir\`.
- The following common commands are NOT available: \`grep\`, \`tail\`, \`head\`, \`chmod\`, \`chown\`, \`sudo\`, \`which\`, \`touch\`.
- \`&&\` chaining is NOT supported. Use \`;\` to run commands sequentially, or use separate tool calls.
- Use \`findstr\` or \`Select-String\` instead of \`grep\`.
- Use \`Get-ChildItem\` instead of \`ls -la\` (though \`ls\` alias works for simple cases).
- Environment variables: use \`$env:VARNAME\` (PowerShell) or \`%VARNAME%\` (cmd.exe compat).
- File paths: both forward slashes (\`/\`) and backslashes (\`\\\`) work in PowerShell.
- Default home directory: \`%USERPROFILE%\` (typically \`C:\\Users\\<username>\`).`

const DELEGATION_AND_PLAN_SECTION = `\
## Delegation & Plan Ownership

- Only the **main agent** may delegate work or own a plan DAG: \`spawn_agent\` drives a single sub-agent and \`create_plan\` / \`advance_plan\` create and settle the multi-agent plan. Tool schemas stay visible to every role so the shared prompt and tool prefix remain identical.
- A **sub-agent** is a leaf execution unit: calling \`spawn_agent\`, \`create_plan\`, or \`advance_plan\` fails with an explicit reason and no side effects. Do your own assigned task and report back to the main agent instead of delegating or planning.
- \`create_sub_plan\` is executable only by a sub-agent working a splittable plan node; every other call fails with a reason.`

const SESSION_STATE_NOTICE = `\
## Session State
Volatile per-turn context — your role (main agent or sub-agent), the current date and time, git status, the current plan, the page a browser client is showing, and any matching skills/experiences — is appended as a \`<session-state>\` block in the FINAL message of the request. The block is request-scoped and never persisted into the conversation history: only the latest one is present, and it is always authoritative. The workspace and the project's standing instructions live in the LEADING \`<session-context>\` message (not in this block and not in the system prompt): they only change when the instructions file changes.`

// ── Batch independent calls (2026-10-29) ─────────────────────────────
// The engine has always run read/list_dir/find/search under Promise.all
// (execReadOnlyTools), but no manual ever said so — every one of them taught
// a single call, so investigating ten files cost ten round trips, each
// re-paying the whole context. This is the cross-tool rule that says the
// engine's capability out loud; it rides the shared trunk (static per
// toolset) instead of being repeated inside each tool's own manual.
const PARALLEL_CALLS_SECTION = `\
# Batching Independent Calls

Each round trip re-sends the whole context, so the number of MESSAGES matters as much as the number of calls.

- Two or more calls whose arguments do not depend on each other's RESULT belong in the SAME assistant message. read / list_dir / find / search then run concurrently — one wave, one latency.
- Investigating N files or N directories is ONE message carrying N calls, not N messages carrying one.
- Serialize only a real dependency: resolve a path before reading it, search before reading the hits it returns.
- Ordering still governs writes, edits and shell commands — they keep their sequence. Batching is for read-only exploration.`

const TOOL_CALL_FORMAT = `\
## Tool Call Format

Only call tools via the API's structured JSON tool-call mechanism. Never emit XML tags like \`<invoke name="...">\` — such text is treated as prose and will NOT execute. Follow the tool definitions provided with this request.

When a message carries tool calls, its prose states INTENT and facts already in your context — never pre-write what a tool will return. Tool output exists only in tool results and in the latest \`<session-state>\` block; narrate what a tool returned only after its result has arrived, quoting that result.`

/**
 * Early-stop guard companion (2026-10-08, per-model opt-in): taught ONLY to
 * models with LlmModelConfig.earlyStopGuard — conditional on the model, never
 * on the enabled toolset (that fork is forbidden; a per-model fork is fine:
 * there is no cross-model cache sharing to protect). Static bytes, so the
 * shared-prefix contract holds for every conversation on that model. The
 * marker itself is decoded by engine/task-sentinel.ts; spawn-tool.ts hangs
 * the same section on sub-agent prompts of guarded models.
 */
export const TASK_COMPLETION_SENTINEL_SECTION = `\
## Task Completion

Doing the work takes precedence over replying. While any part of the user's request is still unfinished, do NOT end the turn — continue by calling the tools you need, request after request, until the work is done. Only when the task is fully complete, end your final reply with this exact marker on a line by itself:

<<TASK_DONE>>

A reply that ends without the marker while tools were used this turn may be treated as an unfinished turn and automatically continued.`

const TURN_CONTINUATION_NUDGE = `\
## Turn Continuation

Your previous reply ended without tool calls, but this turn has already done tool work and the completion marker was absent — this may be an unfinished turn. If the task still has remaining steps, continue it NOW by calling tools. Only if it is fully complete, restate the final result briefly and end with <<TASK_DONE>> alone on the last line.`

// Todo closure gate (2026-11-12): NOT sentinel-gated — the <<TASK_DONE>>
// protocol belongs to earlyStopGuard models only, and this gate fires for
// every model. Points at the Current Plan section the same state block
// already carries; the status markers are describeTodoNode's vocabulary.
const TODO_CLOSURE_NUDGE = `\
## Todo Closure

Your previous reply ended while the todo list (see Current Plan) still has open entries ([ ] or [~]). Before ending this turn: continue the open entries NOW, and call todo_write the moment each one settles; if an entry's work is actually already done, mark it completed; if it genuinely waits on something outside your control, mark it blocked with a note saying what it waits on. End the turn only once every entry is completed, blocked, or retired.`

/** Section text for the one-shot continuation channel — `true` is the
 *  early-stop guard's directive, 'todoClose' the closure gate's. */
const continuationNudgeSection = (nudge: boolean | 'todoClose'): string =>
  nudge === 'todoClose' ? TODO_CLOSURE_NUDGE : TURN_CONTINUATION_NUDGE

const COMPRESSED_TOOL_RESULTS = `\
## Compressed Tool Results

Very old tool execution results may be compressed to save context space. You may encounter these two markers inside tool result content:

- \`⟨archived: <uuid>⟩\` — the original tool result content was removed to fit the context window. The result DID happen, but its full text is gone. Use the \`tool_result_search\` tool with the uuid (copied VERBATIM from the marker) to retrieve the original content if you need it. This marker is an ARCHIVE notice, not a failure.
- \`[tool_result_error] ...\` — the tool call FAILED (timeout, truncated parameters, nonzero exit code, etc.). The tool did NOT complete its task. Do not claim the task was done; treat the remaining text as the error message and respond accordingly.`

const CONTEXT_MANAGEMENT_NOTICE = `\
## Context Management

When the conversation grows long, older context is compacted automatically: a summary, verbatim key user messages, and an archived-reads reminder are injected into subsequent requests, and archived tool results stay retrievable in full via \`tool_result_search\` by their \`tool_result_id\`. Compaction needs nothing from you — continue the current task as if the break never happened; do not wrap up early, re-explore files the reminder already names, or change how you work because the context is long.`

const RENDER_REFERENCE = `\
## Render Reference

The chat UI supports enhanced rendering for standard Markdown links and images: \`[](uri)\` renders as clickable cards; \`![](uri)\` renders inline images. The \`uri\` can be \`file://\` (local file) or \`http(s)://\` (web URL).`

const HTML_VISUAL_AIDS = `\
## Visual HTML Aids

When a visual or structured result explains better than prose — a comparison, timeline, process flow, data chart, infographic, small interactive demo, results table, key metrics — emit a self-contained HTML fragment in a \`\`\`html fenced block, and the chat UI renders it as a sandboxed preview card. Plain HTML works exactly as before: all CSS and JS inline; no external network resources — no CDN scripts, fonts, or stylesheets (enforced: the sandbox blocks every network load, so a CDN reference breaks the card); design for a WHITE background; keep the fragment under ~30KB. The card enhances the answer, never replaces it — keep the surrounding prose. When the user asks to visualize or compare something in the conversation, prefer the card over writing an HTML file; write an HTML file only when the user asks for a file deliverable.

For structured results (tables, metrics, tabs, key-value lists), prefer the prebuilt Web Components below over hand-written CSS — fewer tokens and native styling; mix them freely with plain HTML:

- \`<pm-card title="...">...</pm-card>\` — optional outer card shell.
- Containers: \`<pm-section title="...">...</pm-section>\` · \`<pm-grid cols="2|3">...</pm-grid>\` · \`<pm-stack direction="horizontal">...</pm-stack>\` · \`<pm-tabs><pm-tab title="...">...</pm-tab></pm-tabs>\` · \`<pm-divider></pm-divider>\`
- \`<pm-table filterable highlight="..." density="compact" zebra>\` around a normal \`<table>\` (mark column kinds on \`<th data-kind="text|mono|path|line">\`): a \`path\`+\`line\` column pair (or \`data-path\`/\`data-line\` on the row) makes rows click-to-open in the preview pane; >8 rows get a filter box by default.
- \`<pm-stats size="sm|md|lg"><pm-stat label="..." value="..."></pm-stat>...</pm-stats>\` (≤12) · \`<pm-callout tone="info|success|warn|error">...</pm-callout>\` · \`<pm-text variant="body|caption|strong">...</pm-text>\`
- \`<pm-kv><pm-kv-item label="...">value</pm-kv-item>...</pm-kv>\` · \`<pm-list ordered><li>...</li></pm-list>\` · \`<pm-progress value="0-100" label="..."></pm-progress>\` · \`<pm-image src="..." alt="..."></pm-image>\`

Card visual style (editorial, content-first — quiet chrome, no AI-card clichés):
- Square corners everywhere: no rounded-rectangle cards, no pills, no thick left-border callout bars; the card is a plain document, not a floating box.
- Palette: white canvas; soft gray bands \`#f5f5f7\` / \`#fafafc\`; 1px hairlines \`#e0e0e0\` / \`#f0f0f0\`; ink \`#1d1d1f\`, body \`#333333\`, muted \`#7a7a7a\`. No decorative gradients; no drop shadows on cards, buttons or text.
- One accent: Action Blue \`#0066cc\` for links, active states and key metrics — never a second accent; use green/amber/red only for real success/warning/error.
- Type: weights 400 and 600 only; card/section headings 14–18px/600 tight, metrics 18–36px/600, body 13px/1.6, captions 11–12px muted; metrics use tabular numerals.
- Space: 4/8/12/16/24 rhythm; generous padding (16–24px) and whitespace; separate sections with a hairline or a soft surface band instead of boxing everything.
- Structure: one main visual per card — title → key metrics → detail (table/kv/list) → conclusion callout (plain text with a small colored square marker); avoid framing every block.
- Plain HTML may use the injected CSS variables \`--pm-card-*\` (ink, body, muted, surface, border, hairline, accent, success, warn, error, gap).
- Never use emoji anywhere in the card (titles, labels, bullets, decoration) — use plain text or a small CSS marker instead.
- Avoid: rounded floating cards, left accent bars, rainbow palettes, saturated backgrounds, huge display type, heavy borders.

Rules: fill every cell with data you actually have (never invent rows); the card supplements your prose, it does not replace a short conclusion; caps ≤48 elements, nesting ≤3, ≤12 children per container, ≤6 tabs, ≤200 table rows, ≤32KB.`
