// ── Role / capability policy (PLAN-subagent-unification 2027-01-01) ──
// The tool TABLE is shared byte-for-byte between the main agent and its
// sub-agents (prompt-cache prefix contract). What differs is POLICY at the
// execution gate: the delegation trio is visible to every role but only the
// main agent may execute it; create_sub_plan is visible to every role but only
// a splittable plan-node sub-agent may execute it; the explore preset is an
// execution policy (read-only allow set) rather than a schema whitelist.
import type { AgentEngineOptions } from '../AgentEngine'
import { READ_TIER_TOOLS } from './tool-tiers'

export type SessionRole = 'main' | 'subagent' | 'derived'

/** The delegation / plan-ownership trio: visible in every schema, executable
 *  only by the main agent. Single source — the prompt teaching and the
 *  execution guard both read this list. */
export const MAIN_ONLY_TOOLS: ReadonlySet<string> = new Set(['spawn_agent', 'create_plan', 'advance_plan'])
export const MAIN_ONLY_TOOL_LIST: readonly string[] = [...MAIN_ONLY_TOOLS]

export function sessionRoleOf(opts: Pick<AgentEngineOptions, 'sessionRole' | 'systemPromptOverride'>): SessionRole {
  if (opts.sessionRole === 'subagent') return 'subagent'
  if (opts.sessionRole === 'derived') return 'derived'
  if (opts.systemPromptOverride) return 'derived'
  return 'main'
}

export function isSubagentRole(opts: Pick<AgentEngineOptions, 'sessionRole' | 'systemPromptOverride'>): boolean {
  return sessionRoleOf(opts) === 'subagent'
}

/** Read-only allow set for the explore execution policy. Everything not named
 *  here is refused at the dispatch gate — including MCP tools, script, install,
 *  browser, page writes and every write/exec built-in. `pick_tool` / `call`
 *  stay allowed only as lazy-discovery plumbing; an unwrapped inner call is
 *  checked against this same set by name. */
export const EXPLORE_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  ...READ_TIER_TOOLS,
  'recall',
  'pick_tool',
  'call',
])

export function explorePolicyBlocked(name: string, opts: Pick<AgentEngineOptions, 'policy'>): boolean {
  if (!opts.policy?.explore) return false
  return !EXPLORE_ALLOWED_TOOLS.has(name)
}

/** Human/model-facing refusal for a tool this engine's role or policy may not
 *  execute. Returns null when the call is allowed. Checked before approvals,
 *  slot acquisition and plan mutation so a refused call has zero side effects. */
export function capabilityRejection(name: string, opts: Pick<AgentEngineOptions, 'sessionRole' | 'systemPromptOverride' | 'spawnPlanSplit' | 'policy'>): string | null {
  const role = sessionRoleOf(opts)
  if (MAIN_ONLY_TOOLS.has(name) && role !== 'main') {
    if (name === 'spawn_agent') {
      return 'spawn_agent is not available to a sub-agent: sub-agents are leaf execution units and cannot delegate or spawn further sub-agents. Complete your own task and report back.'
    }
    if (name === 'create_plan') {
      return 'create_plan is not available to a sub-agent: creating the plan DAG belongs to the main agent. Execute your own task and report back.'
    }
    return 'advance_plan is not available to a sub-agent: settling the plan DAG belongs to the main agent. Execute your own task and report back.'
  }
  if (name === 'create_sub_plan' && !(role === 'subagent' && opts.spawnPlanSplit)) {
    if (role === 'subagent') {
      return 'create_sub_plan is only available to a sub-agent executing a splittable plan node.'
    }
    return 'create_sub_plan is only available to a sub-agent executing a splittable plan node; the main agent manages the plan with create_plan / advance_plan.'
  }
  if (explorePolicyBlocked(name, opts)) {
    return `Explore mode is read-only: "${name}" is not permitted. Use search / find / read / list_dir / recall (and office_read / office_inspect / office_search) to gather findings, then report the path:line map.`
  }
  return null
}
