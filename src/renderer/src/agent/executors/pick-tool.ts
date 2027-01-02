// ── pick_tool implementation (moved out of ToolExecutor 0.4.1) ──
// Tool discovery (PLAN-lazy-tool-call: the help half of the lazy door): direct
// names, per-server / built-in category lookup, and LLM intent matching over
// lazily-loaded tools (MCP + gated built-ins). It loads schemas and manuals
// into the conversation; execution goes through `call` (engine/lazy-call.ts).

import { getHost } from '../host'
import { getCachedMcpServers } from '../mcp-cache'
import { ServerSelectionAgent } from '../one-shot-agent'
import { BUILTIN_CATEGORY_SUMMARIES, isBuiltinServerId } from '../../tools/builtin-gate'
import { collectLazyCandidates, sessionDiscoversMcp, type LazyCandidate, type LazyCandidateSet, type LazyMcpServer } from '../engine/lazy-candidates'
import type { ToolUseBlock } from '../../types/agent'
import type { ToolExecContext } from './context'

/** Rejection-side teaching (failure-time, zero cost on the happy path): every
 *  "not found" answer names the self-check so the model never has to guess at
 *  tool existence twice. */
const LIST_HINT = 'Call pick_tool with no arguments to list every lazy tool and category (and which ones are already loaded).'

/** One loadable tool: an MCP tool, or a gated built-in (whose `instructions`
 *  manual rides the help result — lazy manuals never enter the system
 *  prompt's Tool Protocols, so the shared trunk stays byte-stable). */
interface PickCandidate {
  name: string
  serverId: string
  description: string
  inputSchema: any
  instructions?: string
}

/** Everything the four modes draw from: the session's lazy candidate set
 *  (the permission single source — see engine/lazy-candidates.ts) flattened
 *  into the pick shape, plus the servers a rejection may honestly name. */
interface CandidateView {
  set: LazyCandidateSet
  all: PickCandidate[]
  nameable: LazyMcpServer[]
}

const toPick = (c: LazyCandidate): PickCandidate =>
  c.kind === 'builtin'
    ? { name: c.name, serverId: c.serverId, description: c.description, inputSchema: c.inputSchema, instructions: c.instructions }
    : { name: c.name, serverId: c.serverId, description: c.description, inputSchema: c.inputSchema }

async function loadCandidates(ex: ToolExecContext): Promise<CandidateView> {
  // 可用连接器白名单（专家 / 子代理）：白名单外的服务器连候选都不进，
  // 否则 pick_tool 会成为绕过限制的入口。undefined = 不限制，空数组 = 一个
  // 都不许用。四个模式共用。
  const allowedMcpServersSet = ex.opts.allowedMcpServers ? new Set(ex.opts.allowedMcpServers) : undefined
  const allowedToolsSet = ex.opts.allowedTools ? new Set(ex.opts.allowedTools) : undefined
  // 工具白名单（explore 预设 / 工具工作室的钉死 toolset）按内层工具名求值，
  // 白名单外的 gated 内置同样不进候选——help 说「loaded」的武器必须真的
  // 调得动。MCP 发现与否与 tool-collection 同一条规矩（sessionDiscoversMcp）。
  const mcpDiscovery = sessionDiscoversMcp({
    pinnedPrompt: !!ex.opts.systemPromptOverride && ex.opts.sessionRole !== 'subagent',
    hasToolWhitelist: !!allowedToolsSet,
    hasServerWhitelist: !!allowedMcpServersSet,
  })
  const servers = (await getHost().mcpListServers()) as unknown as LazyMcpServer[]
  const set = collectLazyCandidates({
    enabledTools: ex.opts.toolManager.getEnabledTools(),
    mcpServers: servers,
    allowedToolsSet,
    allowedMcpServersSet,
    spawnedToolset: false,
    mcpDiscovery,
  })
  return {
    set,
    all: [...set.builtin, ...set.mcp].map(toPick),
    nameable: mcpDiscovery ? servers.filter(s => !allowedMcpServersSet || allowedMcpServersSet.has(s.id)) : [],
  }
}

export async function execPickTool(
  ex: ToolExecContext, t: ToolUseBlock, setSelectedTools: (names: string[]) => void,
  getActivatedTools?: () => string[],
): Promise<void> {
  t.status = 'running'; ex.notify()
  try {
    const { set, all: allTools, nameable } = await loadCandidates(ex)

    // Helper: format tool selection result for display
    const srcLabel = (serverId: string): string => isBuiltinServerId(serverId) ? `built-in ${serverId.slice('builtin:'.length)}` : serverId
    const selectHeader = (tools: Array<{ serverId: string }>): string => {
      const hasMcp = tools.some(t => !isBuiltinServerId(t.serverId))
      const hasBuiltin = tools.some(t => isBuiltinServerId(t.serverId))
      if (hasMcp && hasBuiltin) return '## Selected Tools'
      return hasBuiltin ? '## Selected Built-in Tools' : '## Selected MCP Tools'
    }
    const formatResult = (tools: PickCandidate[], header: string): string => {
      const lines = tools.map(t =>
        `- **${t.name}** (from \`${srcLabel(t.serverId)}\`): ${t.description || '(no description)'}`
      )
      // Compact serialization (PLAN-lazy-tool-call C3): this result is the ONLY
      // copy of the schema in the conversation, and it stays in history until
      // compaction — the pretty-printed form re-paid ~32% of these bytes on
      // every later request.
      const schemas = tools.map(t => {
        const schema = t.inputSchema && Object.keys(t.inputSchema).length > 0
          ? JSON.stringify(t.inputSchema)
          : '{"type":"object"}'
        return `**${t.name}**: ${schema}`
      }).join('\n')
      // Gated built-ins carry their `instructions` manuals HERE instead of the
      // system prompt: the manual lands as ordinary conversation content at
      // the moment of loading, and the shared prefix never moves.
      const manuals = tools
        .map((t) => (t.instructions || '').trim())
        .filter(Boolean)
      const protocols = manuals.length > 0
        ? `\n\n### Usage Protocols\n\n${manuals.join('\n\n')}`
        : ''
      return `${header}\n\n${lines.join('\n')}\n\n### Schemas\n\n${schemas}${protocols}\n\nInvoke with \`call({ name: "<tool>", arguments: <its input> })\`.`
    }
    const serverSummary = (server: LazyMcpServer): string | undefined =>
      server.summary ?? getCachedMcpServers().find(ss => ss.id === server.id)?.summary

    // ── Mode 1: direct name lookup (MCP or gated built-in tools) ──
    const namesInput = t.input?.names as string[] | undefined
    if (namesInput && Array.isArray(namesInput) && namesInput.length > 0) {
      const validNames: string[] = []
      const notFound: string[] = []
      for (const name of namesInput) {
        if (set.byName.has(name)) validNames.push(name)
        else notFound.push(name)
      }
      if (validNames.length === 0) {
        ex.addToolResult(t.id, `No lazy tools found matching names: ${notFound.join(', ')}. ${LIST_HINT}`, true)
        t.exitCode = 1; t.status = 'completed'; ex.notify(); return
      }
      const matched = allTools.filter(t => validNames.includes(t.name))
      setSelectedTools(validNames)
      ex.addToolResult(t.id, formatResult(matched, selectHeader(matched)), false)
      t.exitCode = 0; t.status = 'completed'; ex.notify(); return
    }

    // ── Mode 2: select by server name (new) ────────────────────────
    const serverNameInput = String(t.input?.serverName || '').trim()
    if (serverNameInput) {
      // Match by id first, then by name (case-insensitive)
      const key = serverNameInput.toLowerCase()
      const entry = [...set.byServer.values()].find(e =>
        e.server.id.toLowerCase() === key || e.server.name.toLowerCase() === key
      )
      if (entry) {
        const serverTools = entry.tools.map(toPick)
        const toolNames = serverTools.map(t => t.name)
        const summary = serverSummary(entry.server)
        const header = summary
          ? `## Server "${entry.server.name}" Loaded\n\n${summary}`
          : `## Server "${entry.server.name}" Loaded (${toolNames.length} tools)`
        setSelectedTools(toolNames)
        ex.addToolResult(t.id, formatResult(serverTools, header), false)
        t.exitCode = 0; t.status = 'completed'; ex.notify(); return
      }

      // Built-in category fallback: serverName matches a gated category
      // (e.g. "git", "office", or "builtin:git")
      const category = serverNameInput.replace(/^builtin:/, '').toLowerCase()
      const catDefs = set.byCategory.get(category) ?? []
      if (catDefs.length > 0) {
        const catTools = catDefs.map(toPick)
        const names = catTools.map(t => t.name)
        const summary = BUILTIN_CATEGORY_SUMMARIES[category]
        const header = summary
          ? `## Built-in category "${category}" Loaded\n\n${summary}`
          : `## Built-in category "${category}" Loaded (${names.length} tools)`
        setSelectedTools(names)
        ex.addToolResult(t.id, formatResult(catTools, header), false)
        t.exitCode = 0; t.status = 'completed'; ex.notify(); return
      }

      ex.addToolResult(t.id, `Server or category "${serverNameInput}" not found. Available servers: ${nameable.filter(s => s.status === 'connected').map(s => s.id).join(', ') || '(none)'}. Available built-in categories: ${[...set.byCategory.keys()].join(', ')}. ${LIST_HINT}`, true)
      t.exitCode = 1; t.status = 'completed'; ex.notify(); return
    }

    // ── Mode 0: no arguments → list what is lazy (PLAN-tool-issues #5) ──
    // The pick_tool description already carries the index rows, but a model
    // that called an unloaded tool by name got only a rejection and had no way
    // to ASK (8 such rejections in the user's library). The listing is the
    // same whitelist-filtered candidate set the other modes draw from; `*`
    // marks what this conversation already loaded, read through the engine
    // getter when wired.
    const intent = String(t.input?.intent || '')
    if (!intent) {
      const active = new Set(getActivatedTools?.() ?? [])
      const mark = (name: string): string => active.has(name) ? `${name}*` : name
      const builtinRows = [...set.byCategory].map(([cat, defs]) => {
        const summary = BUILTIN_CATEGORY_SUMMARIES[cat]
        return `- **${cat}**: ${defs.map(d => mark(d.name)).join(', ')}${summary ? ` — ${summary}` : ''}`
      })
      const mcpRows = [...set.byServer.values()].map(e => {
        const summary = serverSummary(e.server)
        return `- **${e.server.id}** "${e.server.name}": ${e.tools.map(x => mark(x.name)).join(', ') || '(no tools)'}${summary ? ` — ${summary}` : ''}`
      })
      if (builtinRows.length === 0 && mcpRows.length === 0) {
        ex.addToolResult(t.id, 'Nothing is lazy right now: no connected MCP servers and no lazy built-in categories. Every enabled tool is already in your tool list.', false)
        t.exitCode = 0; t.status = 'completed'; ex.notify(); return
      }
      const sections = [
        '## Lazy Tools (not in your tool list)',
        'Always-on tools are already in your tool list and are not repeated here. `*` = already loaded in this conversation.',
        ...(builtinRows.length > 0 ? ['### Built-in categories', ...builtinRows] : []),
        ...(mcpRows.length > 0 ? ['### MCP servers (connected)', ...mcpRows] : []),
        'Load with `pick_tool({ names: [...] })`, `pick_tool({ serverName: "<category or server id>" })`, or `pick_tool({ intent: "..." })`, then invoke with `call`.',
      ]
      ex.addToolResult(t.id, sections.join('\n\n'), false)
      t.exitCode = 0; t.status = 'completed'; ex.notify(); return
    }

    // ── Mode 3: intent-based matching (server level) ───────────────

    t.output = `Matching intent to lazy tools (MCP servers and built-in categories): ${intent.slice(0, 80)}...`; ex.notify()
    if (allTools.length === 0) {
      ex.addToolResult(t.id, 'No lazy tools available.', false)
      t.exitCode = 0; t.status = 'completed'; ex.notify(); return
    }

    // Server-level summary list for the server selection agent — drawn from
    // the same whitelist-filtered candidate set, or the agent would hand back
    // ids whose tools the candidates never carried ("No tools found").
    let serverList = [...set.byServer.values()]
      .map(e => {
        const summary = serverSummary(e.server)
        return summary
          ? `- [${e.server.id}] ${summary}`
          : `- [${e.server.id}] ${e.server.name} (${e.tools.length} tools)`
      })
      .join('\n')
    // Synthetic rows (one per gated built-in category) so the selection agent can
    // pick built-ins at the same granularity as MCP servers.
    for (const [cat, defs] of set.byCategory) {
      const summary = BUILTIN_CATEGORY_SUMMARIES[cat]
      serverList += `\n- [${defs[0]!.serverId}] ${summary || `${cat} (${defs.length} tools)`}`
    }

    const svAgent = new ServerSelectionAgent()
    const selectedServerIds = await svAgent.execute(
      { intent, serverList },
      { llmConfig: { adapter: ex.opts.adapter, apiKey: ex.opts.apiKey || '', baseURL: ex.opts.baseURL, model: ex.opts.model, modelMaxTokens: ex.opts.maxTokens }, maxOutputTokens: 200 }
    )

    if (selectedServerIds.length === 0) {
      ex.addToolResult(t.id, 'No matching servers or categories found.', false)
      t.exitCode = 0; t.status = 'completed'; ex.notify(); return
    }

    // Load ALL tools from matched servers
    const matchedTools = allTools.filter(t => selectedServerIds.includes(t.serverId))
    if (matchedTools.length === 0) {
      ex.addToolResult(t.id, `No tools found for servers: ${selectedServerIds.join(', ')}.`, false)
      t.exitCode = 0; t.status = 'completed'; ex.notify(); return
    }

    const selectedNames2 = matchedTools.map(t => t.name)
    const serverNames2 = [...new Set(matchedTools.map(t => t.serverId))].join(', ')
    setSelectedTools(selectedNames2)
    const headerTitle = selectHeader(matchedTools).replace('## ', '')
    ex.addToolResult(t.id, formatResult(matchedTools, `## ${headerTitle} from: ${serverNames2}`), false)
    t.exitCode = 0
  } catch (err) { ex.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'pick_tool failed'}`, true); t.exitCode = -1 }
  t.status = 'completed'; ex.notify()
}
