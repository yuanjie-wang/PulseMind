/**
 * Lazy-tool candidate source (PLAN-lazy-tool-call, wave 0).
 *
 * ONE function answers "which lazily-loaded tools may THIS session reach":
 * the gated built-ins and the MCP tools that pass every permission surface
 * the session carries — user enablement, `allowedTools` (sub-agent / expert /
 * explore / tool-studio whitelists), `allowedMcpServers`, the spawned-agent
 * deny list, and the pinned-toolset rule (a session with both a spawn prompt
 * and a tool whitelist never discovers MCP).
 *
 * pick_tool (help) and call (execute) both draw from it: what help cannot
 * list, call cannot invoke. The whitelist was why the extension session
 * excluded pick_tool outright (page-tools.ts: 「would reopen gated built-ins
 * and MCP tools — allowedToolsSet does not filter MCP names」) — with this
 * source applying the whitelist to both halves, a restricted pick_tool is
 * safe to inject.
 *
 * Pure: takes the enabled definitions and the server list, touches no host.
 */
import type { ToolDefinition, ToolInputSchema } from '../../tools/types'
import { SUB_AGENT_DENY_TOOLS } from '../../tools/built-in-tools'
import { builtinCategoryServerId } from '../../tools/builtin-gate'

export interface LazyMcpServer {
  id: string
  name: string
  status: string
  summary?: string
  tools: ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }>
}

export interface LazyCandidateSources {
  /** Enabled tool states (`toolManager.getEnabledTools()`). */
  enabledTools: ReadonlyArray<{ definition: ToolDefinition }>
  /** Servers as the MCP cache / host reports them; only `connected` ones yield candidates. */
  mcpServers: ReadonlyArray<LazyMcpServer>
  /** undefined = no restriction; a Set (even empty) is the whitelist, matched on the INNER tool name. */
  allowedToolsSet?: Set<string>
  /** undefined = no restriction; a Set (even empty) is the whitelist, matched on server id. */
  allowedMcpServersSet?: Set<string>
  /** A spawned sub-agent: the plan/delegation trio is denied at the source. */
  spawnedToolset?: boolean
  /** false = the session's toolset is pinned (spawn prompt + whitelist): no MCP discovery. Default true. */
  mcpDiscovery?: boolean
}

export interface LazyBuiltinCandidate {
  kind: 'builtin'
  name: string
  category: string
  /** `builtin:<category>` — the pseudo-server id the index rows and pick_tool share. */
  serverId: string
  description: string
  inputSchema: ToolInputSchema
  instructions?: string
  definition: ToolDefinition
}

export interface LazyMcpCandidate {
  kind: 'mcp'
  name: string
  serverId: string
  serverName: string
  description: string
  /** Raw schema as the server declared it; callers sanitize before it rides a wire. */
  inputSchema: unknown
}

export type LazyCandidate = LazyBuiltinCandidate | LazyMcpCandidate

export interface LazyCandidateSet {
  builtin: LazyBuiltinCandidate[]
  mcp: LazyMcpCandidate[]
  /** Every candidate by tool name. MCP collisions keep the first server's tool (collection's rule). */
  byName: Map<string, LazyCandidate>
  /** category → its gated built-ins, registry order. */
  byCategory: Map<string, LazyBuiltinCandidate[]>
  /** server id → the server and the candidates it contributed. */
  byServer: Map<string, { server: LazyMcpServer; tools: LazyMcpCandidate[] }>
  /** The session's DIRECT built-ins (always-on, inside every whitelist): what
   *  a rejected `call` can honestly point back at — "call it directly" beats
   *  sending the model hunting through pick_tool for `read`. */
  directNames: ReadonlySet<string>
}

/** Whether a session discovers MCP servers at all — ONE rule for the tool
 *  collection and pick_tool (they used to carry separate copies of it).
 *
 *  - no tool whitelist → yes (a plain session and a spawned sub-agent inherit
 *    the host's connectors);
 *  - tool whitelist + pinned prompt → no (explore sub-agent, tool studio: the
 *    toolset is pinned wholesale);
 *  - tool whitelist + server whitelist → yes, cut to the named servers (an
 *    expert's 可用连接器);
 *  - tool whitelist alone → no. A tool whitelist is exhaustive — it names
 *    every callable tool and none of those is an MCP tool. The extension
 *    session is this case: before the lazy door it discovered servers and
 *    simply could not reach them (pick_tool was outside its whitelist); with
 *    pick_tool + call auto-injected, the discovery flag is what keeps MCP out.
 */
export function sessionDiscoversMcp(src: { pinnedPrompt: boolean; hasToolWhitelist: boolean; hasServerWhitelist: boolean }): boolean {
  if (!src.hasToolWhitelist) return true
  return !src.pinnedPrompt && src.hasServerWhitelist
}

export function collectLazyCandidates(src: LazyCandidateSources): LazyCandidateSet {
  const directNames = new Set<string>()
  const set: LazyCandidateSet = { builtin: [], mcp: [], byName: new Map(), byCategory: new Map(), byServer: new Map(), directNames }

  for (const { definition: d } of src.enabledTools) {
    if (src.spawnedToolset && SUB_AGENT_DENY_TOOLS.includes(d.name)) continue
    if (src.allowedToolsSet && !src.allowedToolsSet.has(d.name)) continue
    if (d.availability !== 'gated') {
      directNames.add(d.name)
      continue
    }
    const candidate: LazyBuiltinCandidate = {
      kind: 'builtin',
      name: d.name,
      category: d.category,
      serverId: builtinCategoryServerId(d.category),
      description: d.description,
      inputSchema: d.input_schema,
      instructions: d.instructions,
      definition: d,
    }
    set.builtin.push(candidate)
    set.byName.set(d.name, candidate)
    const siblings = set.byCategory.get(d.category)
    if (siblings) siblings.push(candidate)
    else set.byCategory.set(d.category, [candidate])
  }

  // Every enabled built-in owns its name: dispatch is by name, so an MCP tool
  // that reuses one (always-on or gated) is unreachable through the lazy door.
  const takenNames = new Set(src.enabledTools.map(({ definition: d }) => d.name))

  if (src.mcpDiscovery === false) return set

  for (const server of src.mcpServers) {
    if (server.status !== 'connected') continue
    if (src.allowedMcpServersSet && !src.allowedMcpServersSet.has(server.id)) continue
    const contributed: LazyMcpCandidate[] = []
    for (const tool of server.tools) {
      // A name already taken — by a built-in or an earlier server — is not a
      // candidate: the first owner keeps it.
      if (takenNames.has(tool.name) || set.byName.has(tool.name)) continue
      const candidate: LazyMcpCandidate = {
        kind: 'mcp',
        name: tool.name,
        serverId: server.id,
        serverName: server.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema,
      }
      set.mcp.push(candidate)
      set.byName.set(tool.name, candidate)
      contributed.push(candidate)
    }
    set.byServer.set(server.id, { server, tools: contributed })
  }

  return set
}

/** The candidate set expressed as the engine's name → server-id owner map
 *  (`mcpToolOwner`): what tells dispatch a name is an MCP call. */
export function lazyMcpOwnerMap(set: LazyCandidateSet): Map<string, string> {
  const owner = new Map<string, string>()
  for (const tool of set.mcp) owner.set(tool.name, tool.serverId)
  return owner
}
