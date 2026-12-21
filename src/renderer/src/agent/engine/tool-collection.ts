/**
 * Tool collection (PLAN-0.3.5 refactor, split 6/5; PLAN-lazy-tool-call
 * 2026-12-20): the per-session toolset.
 *
 * The tools array is a SESSION CONSTANT (PLAN-lazy-tool-call C1): every
 * request of a conversation ships the same system → tools → messages prefix,
 * so the provider's cached prefix holds turn after turn. Lazy tools — gated
 * built-ins and every MCP tool — therefore NEVER enter it, whatever the user
 * enables, activates or connects mid-conversation. They are reachable through
 * one door: `pick_tool` (the index rows ride its description; its result
 * carries the schema + manual) and `call` (ingest unwraps it into the inner
 * tool — engine/lazy-call.ts). The permission single source for both is
 * engine/lazy-candidates.ts.
 */
import type { ToolManager } from '../../tools/ToolManager'
import { BUILTIN_CATEGORY_SUMMARIES, BUILTIN_LAZY_NOTES } from '../../tools/builtin-gate'
import { PAGE_BUILT_IN_TOOLS, SUB_AGENT_DENY_TOOLS, SUB_PLAN_BUILT_IN_TOOLS } from '../../tools/built-in-tools'
import type { AgentEngineOptions } from '../AgentEngine'
import { STAGE_FINISH_TOOL, buildStageFinishTool } from '../../../../shared/workflow/finish-tool'
import { ensureCache, getCachedExpertProfiles, getCachedMcpServers, refreshMcpServers } from '../mcp-cache'
import { registerToolDescriptions } from '../../components/chat/tool-descriptions'
import { collectLazyCandidates, lazyMcpOwnerMap, sessionDiscoversMcp, type LazyCandidateSet } from './lazy-candidates'
import { buildLazyCallTool } from './lazy-call'

export interface ToolCollectionDeps {
  mcpToolOwner: Map<string, string>
  allowedMcpServersSet?: Set<string>
  allowedToolsSet?: Set<string>
  /** Written through: lazy tools whose help was loaded this conversation —
   *  the listing's `*` mark, nothing more. */
  selectedBuiltinTools: string[]
  selectedMcpTools: string[]
  /** Written through: this session's lazy candidate set — what `call` may
   *  unwrap into and which history blocks the adapters re-wrap. Optional so
   *  test stubs keep working. */
  lazyCandidates?: LazyCandidateSet | null
  spawnSystemPrompt?: string
  opts: AgentEngineOptions
}

/** One index row per activation unit (a built-in category or an MCP server),
 *  appended to pick_tool's description. Deterministic content ONLY (C1: the
 *  row sits in the tools block, so one volatile byte re-bills the whole
 *  prefix): category summary + tool names, server name + tool names. No
 *  connection tags and no server summaries — those change without the
 *  membership changing. A behavior-constraint lazy tool carries its one-line
 *  constraint next to its name (BUILTIN_LAZY_NOTES, §5.8): its manual rides
 *  the help result, which arrives after the loading decision was made. */
export function lazyIndexRows(set: LazyCandidateSet): string[] {
  const rows: string[] = []
  for (const [category, defs] of set.byCategory) {
    const summary = BUILTIN_CATEGORY_SUMMARIES[category] || `${category} (${defs.length} tools)`
    const names = defs.map((d) => (BUILTIN_LAZY_NOTES[d.name] ? `${d.name} (${BUILTIN_LAZY_NOTES[d.name]})` : d.name))
    rows.push(`- [${defs[0]!.serverId}] ${summary} | tools(${defs.length}): ${names.join(', ')}`)
  }
  for (const { server, tools } of set.byServer.values()) {
    if (tools.length === 0) continue
    rows.push(`- [${server.id}] ${server.name} | tools(${tools.length}): ${tools.map((t) => t.name).join(', ')}`)
  }
  return rows
}

const LAZY_INDEX_LEAD =
  'Lazy tools — not in your tool list. This list is the index: `pick_tool` returns a tool\'s schema and manual, then invoke it with `call`.'

export async function collectEnabledTools(deps: ToolCollectionDeps, toolManager: ToolManager): Promise<any[]> {
  // Ensure the MCP cache is populated before reading (constructor fires ensureCache
  // as fire-and-forget, so this may be the first time we await it).
  await ensureCache()

  let enabledTools = toolManager.getEnabledTools().map((t) => t.definition)

  // ── Sub-agent tool boundary (PLAN-plan-split v2 R2, user ruling 2026-09-29) ──
  // A spawned sub-agent plans nothing, settles nothing and delegates nothing:
  // create_plan / advance_plan (private-plan scratch, invisible to the parent)
  // and spawn_agent (nested dispatch — the recursive fan-out the slot limiter
  // could only BOUND) are removed at the source. The executors keep matching
  // early-return guards: collection hides the schema, the guard catches an
  // out-of-schema hallucinated call (dispatch is by NAME).
  if (deps.opts.spawnedToolset) {
    enabledTools = enabledTools.filter((t) => !SUB_AGENT_DENY_TOOLS.includes(t.name))
  }

  // ── Sub-agent-only growth channel: create_sub_plan (v2 R6) ──
  // One-way door like the page_* family above: merged ONLY for a spawned
  // engine (spawnedToolset) dispatched for a SPLITTABLE plan node —
  // `opts.spawnPlanSplit` carries the bridge constants (nodeRef + attemptId)
  // its executor needs to reach the PARENT plan through spawn-manager's
  // callback. Both flags together: a sub-agent-only tool must never leak into
  // a main-engine toolset, however the opts were assembled.
  if (deps.opts.spawnedToolset && deps.opts.spawnPlanSplit) {
    const known = new Set(enabledTools.map((t) => t.name))
    enabledTools = [...enabledTools, ...SUB_PLAN_BUILT_IN_TOOLS.filter((t) => !known.has(t.name))]
  }

  // ── Hosted page tools: only while a browser client is bound (M2.4) ──
  // The page_* family is extension-only and NOT in the tool registry at all
  // (2026-09-20: 「页面系列工具是仅给插件用的，不用在这里管理」— the capability
  // center has nothing to toggle, a desktop session never carries them), so
  // this merge is the ONE door it enters a toolset through. The tool list is
  // what makes the model reach for these; hiding them when nothing can execute
  // them is the whole gate (Anywhere's rule: "the model must not see browser
  // tools while the extension is offline").
  if (deps.opts.hostedAvailable) {
    const known = new Set(enabledTools.map((t) => t.name))
    enabledTools = [...enabledTools, ...PAGE_BUILT_IN_TOOLS.filter((t) => !known.has(t.name))]
  }

  // ── Lazy tools never enter the tools array (PLAN-lazy-tool-call §5) ──
  // The candidate set is the permission single source: gated built-ins that
  // survive every whitelist, plus the MCP tools of the servers this session
  // discovers (sessionDiscoversMcp — one rule, shared with pick_tool). It
  // feeds, from this one collection:
  //   - `mcpToolOwner` — what tells dispatch a name is an MCP call (now for
  //     the WHOLE lazy set, since no MCP tool is "selected" any more);
  //   - pick_tool's index rows (below) and `call`'s unwrap target;
  //   - the display registry, so a lazy tool's card still finds its label.
  const mcpDiscovery = sessionDiscoversMcp({
    pinnedPrompt: !!deps.spawnSystemPrompt,
    hasToolWhitelist: !!deps.allowedToolsSet,
    hasServerWhitelist: !!deps.allowedMcpServersSet,
  })
  if (mcpDiscovery) await refreshMcpServers() // never rejects; falls back to the cache
  const lazyCandidates = collectLazyCandidates({
    enabledTools: enabledTools.map((definition) => ({ definition })),
    mcpServers: getCachedMcpServers(),
    allowedToolsSet: deps.allowedToolsSet,
    allowedMcpServersSet: deps.allowedMcpServersSet,
    spawnedToolset: deps.opts.spawnedToolset === true,
    mcpDiscovery,
  })
  deps.lazyCandidates = lazyCandidates
  deps.mcpToolOwner.clear()
  for (const [name, serverId] of lazyMcpOwnerMap(lazyCandidates)) deps.mcpToolOwner.set(name, serverId)
  const hasLazy = lazyCandidates.builtin.length + lazyCandidates.mcp.length > 0
  enabledTools = enabledTools.filter((t) => t.availability !== 'gated')

  const skillManager = deps.opts.skillManager
  if (skillManager) {
    const pickSkillIdx = enabledTools.findIndex((t) => t.name === 'pick_skill')
    if (pickSkillIdx !== -1) {
      // Expert/spawn skill whitelist: `undefined` = no restriction, an EMPTY
      // ARRAY = no skill is allowed (mirrors allowedTools/allowedMcpServers).
      const allowedSkills = deps.opts.allowedSkills
      const allowedSkillSet = allowedSkills ? new Set(allowedSkills) : null
      const eSkills = skillManager.getEnabledSkills().filter((s) => !allowedSkillSet || allowedSkillSet.has(s.definition.name))
      if (eSkills.length > 0) {
        const skillNames = eSkills.map((s) => s.definition.name).join(', ')
        enabledTools[pickSkillIdx] = {
          ...enabledTools[pickSkillIdx],
          description: `${enabledTools[pickSkillIdx].description} Available skills: ${skillNames}.`,
        }
      }
    }
  }

  // ── Sub-agent list (injected into spawn_agent description) ──────────
  const spawnAgentIdx = enabledTools.findIndex((t) => t.name === 'spawn_agent')
  if (spawnAgentIdx !== -1) {
    try {
      const profiles = getCachedExpertProfiles()
      const available = profiles.filter((p: any) => p.enabled ?? true)
      if (available.length > 0) {
        const listStr = available
          .map((p: any) => {
            // Prefer the curated one-liner; fall back to a persona snippet.
            const blurb = p.description?.trim() || p.basePrompt?.slice(0, 120).replace(/\n/g, ' ')
            return `- **${p.name}** (ID: \`${p.id}\`)${blurb ? ': ' + blurb : ''}`
          })
          .join('\n')
        enabledTools[spawnAgentIdx] = {
          ...enabledTools[spawnAgentIdx],
          description: `${enabledTools[spawnAgentIdx].description}\n\nAvailable experts:\n${listStr}`,
        }
      }
    } catch {
      /* non-critical */
    }
  }

  // ── The index rides pick_tool's description (C2: never the system prompt,
  // never the transient tail) ─────────────────────────────────────────
  // This list is what tells the model the lazy tools EXIST; the schemas
  // themselves first reach it through a pick_tool result.
  const pickToolIdx = enabledTools.findIndex((t) => t.name === 'pick_tool')
  if (pickToolIdx !== -1 && hasLazy) {
    enabledTools[pickToolIdx] = {
      ...enabledTools[pickToolIdx],
      description: `${enabledTools[pickToolIdx].description}\n\n${LAZY_INDEX_LEAD}\n${lazyIndexRows(lazyCandidates).join('\n')}`,
    }
  }

  // ── Tool whitelist for spawned agents ───────────────────────────
  if (deps.allowedToolsSet) {
    const originalCount = enabledTools.length
    for (let i = enabledTools.length - 1; i >= 0; i--) {
      if (!deps.allowedToolsSet.has(enabledTools[i].name)) enabledTools.splice(i, 1)
    }
    console.log(`[AgentEngine] Sub-agent tool whitelist: kept ${enabledTools.length}/${originalCount} tools`)
  }

  // ── 阶段完成协议（2026-11-11）：finish_stage 只服务流水线阶段会话 ──
  // 合并点在 allowedToolsSet 白名单之后：它不是模型的可选能力，而是阶段会话的
  // 协议面——子代理/工具工作室的白名单不该把完成信号一并滤掉。同名用户工具被
  // 顶掉，否则同名调用会先被 dispatch 到别处，完成信号静默丢失。
  if (deps.opts.stageFinish) {
    const at = enabledTools.findIndex((t) => t.name === STAGE_FINISH_TOOL)
    if (at !== -1) enabledTools.splice(at, 1)
    enabledTools.push(buildStageFinishTool(deps.opts.stageFinish))
  }

  // ── Restricted sessions keep the door to the lazy tools they whitelist ──
  // (PLAN-lazy-tool-call §5.5). The whitelist above is applied on the INNER
  // name, so `call` cannot leave it — which is what made the extension
  // session exclude pick_tool in the first place (page-tools.ts). A pinned
  // toolset that whitelists lazy tools (explore: office_read/office_inspect;
  // extension: whitelisted lazy reads plus office_edit/office_export) therefore gets the pair back, with the
  // candidates already cut to the intersection. pick_tool is added only when
  // the user left it enabled: disabling it is how a user switches lazy tools
  // off, and a whitelist must not override that.
  // (Presence is re-tested HERE, after the whitelist: the index step above
  // found pick_tool in the array and enriched an entry the filter then cut.)
  if (deps.allowedToolsSet && hasLazy && !enabledTools.some((t) => t.name === 'pick_tool')) {
    const def = toolManager.getEnabledTools().find((t) => t.definition.name === 'pick_tool')?.definition
    if (def) enabledTools.push({ ...def, description: `${def.description}\n\n${LAZY_INDEX_LEAD}\n${lazyIndexRows(lazyCandidates).join('\n')}` })
  }

  // ── `call`: injected when there is something to call and a way to learn
  // its schema. Appended last — it is a session constant like the rest. ──
  if (hasLazy && enabledTools.some((t) => t.name === 'pick_tool')) enabledTools.push(buildLazyCallTool())

  // Feed the display layer's name→description registry (PLAN-tool-ux T1):
  // the fallback label for MCP / user tools comes from the schema description,
  // and this is the one point that sees the FINAL toolset every request —
  // plus the lazy candidates, whose cards render although their schemas
  // never ship.
  registerToolDescriptions([
    ...enabledTools,
    ...lazyCandidates.builtin.map((c) => ({ name: c.name, description: c.description })),
    ...lazyCandidates.mcp.map((c) => ({ name: c.name, description: c.description })),
  ])
  return enabledTools
}

/**
 * The enabled built-ins' usage protocols as one system-prompt section.
 *
 * Every built-in definition carries an `instructions` markdown manual (see
 * tool-instructions.ts, each starting with its own `## <tool>` heading); the
 * field was never wired into any request, so the model ran on the two-line
 * descriptions alone — measured consequence: mimo-v2.5 re-dispatched a
 * completed spawn_agent five times in a row because nothing told it that a
 * returned result is the deliverable. Built from the FINAL enabled toolset
 * (after the whitelists), so the prompt never describes a tool
 * the request does not carry. MCP tools carry `instructions: ''` and drop out —
 * and so do GATED tools, on purpose (2026-09-26, PLAN-lazy-tool-call): a lazy
 * tool's manual rides its pick_tool help result instead, landing as ordinary
 * conversation content, so the system prompt is the same for every
 * conversation whatever it goes on to use. Static per toolset, so the
 * provider's cached prefix only moves when the tool schemas move anyway.
 */
export function buildToolProtocols(enabledTools: Array<{ instructions?: string; availability?: string }>): string {
  const sections = enabledTools
    .filter((t) => t.availability !== 'gated')
    .map((t) => (t.instructions || '').trim())
    .filter(Boolean)
  if (sections.length === 0) return ''
  return `# Tool Protocols\n\nHow to use the tools available in this request. These protocols hold for every turn.\n\n${sections.join('\n\n')}`
}
