/** The `page_*` tool family (PLAN-browser-extension §3.4): the names, which of
 *  them only look, and the whitelist an extension session runs with.
 *
 *  This lives in the shared protocol package because four very different places
 *  must agree on it and none of them can import the others:
 *    - the tool definitions (`renderer/src/tools/built-in-tools.ts`)
 *    - the approval tier + routing (`renderer/src/agent/engine/tool-tiers.ts`)
 *    - the default-enabled list (`main/storage/tool-preferences-store.ts`)
 *    - the session whitelist (`main/agent/ws-server.ts`)
 *    - the extension's own dispatcher (`extension/content/page-tools.ts`)
 *
 *  Semantics (decision D2): `page_*` operates on the tab the user is looking
 *  at — real login state, real session. It is deliberately NOT the desktop
 *  `browser` tool, which drives a separate Playwright browser.
 *
 *  Cross-tab (2026-12-18): every page tool other than `page_list_tabs` accepts
 *  an optional `tabId` — the panel's own tab by default, another open tab
 *  (discovered through `page_list_tabs`) when given. Indices are per-tab, so a
 *  follow-up action on another tab must send the same `tabId`. */

export const PAGE_TOOL_NAMES = [
  'page_list_tabs',
  'page_get_content',
  'page_scroll',
  'page_wait',
  'page_click',
  'page_input',
  'page_select',
  'page_navigate',
  'page_back',
  'page_execute_js',
] as const

export type PageToolName = (typeof PAGE_TOOL_NAMES)[number]

/** Tools that only look at the page. They run in parallel and are never held
 *  for approval — the same treatment the file-read tier gets. */
export const PAGE_READ_TOOL_NAMES: ReadonlySet<string> = new Set(['page_list_tabs', 'page_get_content', 'page_scroll', 'page_wait'])

const PAGE_TOOL_NAME_SET: ReadonlySet<string> = new Set(PAGE_TOOL_NAMES)

export function isPageTool(name: string): name is PageToolName {
  return PAGE_TOOL_NAME_SET.has(name)
}

/** Read-only desktop tools an extension-driven session may also call
 *  (2026-12-17). The conversation happens inside a web page, but the user is
 *  still talking to their local assistant — reading workspace files, searching
 *  memory/knowledge, inspecting Office files and reading git history are all
 *  look-only abilities (none writes disk, none runs a command).
 *
 *  Every name here is on the read tier (`tierOfTool` → 'read') or in the
 *  trusted read-only system group (`webfetch`), so none is ever held for
 *  approval.
 *
 *  The lazy entries (`office_*`, `git_*`) are reached through the lazy door
 *  (PLAN-lazy-tool-call §5.5): a session whose whitelist keeps lazy tools gets
 *  `pick_tool` + `call` injected by `collectEnabledTools`, with the candidates
 *  cut to exactly this whitelist — the single source `collectLazyCandidates`
 *  applies the whitelist on the INNER name, so `call` cannot leave it. That is
 *  what made it safe to reverse the old exclusion of `pick_tool` (it used to
 *  reopen gated built-ins and MCP: the whitelist did not filter MCP names).
 *  MCP stays out by `sessionDiscoversMcp`: a tool whitelist without a server
 *  whitelist discovers nothing. */
export const PAGE_SESSION_READ_TOOLS: readonly string[] = [
  // Workspace / file reads
  'read',
  'list_dir',
  'search',
  'find',
  // Office document reads + image OCR
  'office_read',
  'office_inspect',
  'office_search',
  'ocr',
  // Git history reads
  'git_status',
  'git_diff',
  'git_log',
  'git_worktree_list',
  // Memory / knowledge / web reads
  'recall',
  'tool_result_search',
  'webfetch',
]

/** Write-tier desktop tools an extension-driven session may call (2026-12-21).
 *  The conversation still happens inside a web page (and the workspace jail
 *  still applies), but the user may ask the assistant to write/edit workspace
 *  files or produce Office deliverables from there too.
 *
 *  `write`/`edit` are always-on and enter the tools array directly;
 *  `office_edit`/`office_export` are gated and ride the lazy door
 *  (`pick_tool` + `call`) with the same whitelist intersection as the lazy
 *  reads. All four stay on the ordinary approval ladder — at the default
 *  `always-ask` level the engine holds them and the hosted prompt router sends
 *  the approval request to the panel's approval card. */
export const PAGE_SESSION_WRITE_TOOLS: readonly string[] = [
  'write',
  'edit',
  'office_edit',
  'office_export',
]

/** Shell-tier desktop tools an extension-driven session may call (2026-12-21).
 *  `exec` runs in the conversation workspace jail and rides the ordinary
 *  approval ladder (held at `always-ask`, routed to the panel's approval card
 *  as `kind: 'shell'`); `exec_logs` / `exec_list` are read-tier background
 *  task channels and `exec_kill` answers on the exec rung. All four are
 *  always-on built-ins, so they enter the extension tools array directly. */
export const PAGE_SESSION_EXEC_TOOLS: readonly string[] = [
  'exec',
  'exec_logs',
  'exec_kill',
  'exec_list',
]

/** Agent-side workflow tools an extension-driven session may call (2026-12-21):
 *  `pick_skill` activates an installed skill/experience, and `todo_write`
 *  maintains the self-execution progress checklist. Both are always-on system
 *  tools (never approval-held), dispatched on the main-process side; the panel
 *  renders their tool cards like any other call. Delegation
 *  (`spawn_agent`/`create_plan`) still stays out. */
export const PAGE_SESSION_WORKFLOW_TOOLS: readonly string[] = [
  'pick_skill',
  'todo_write',
]

/** What an extension-driven session may call: its own `page_*` family, the
 *  read-only, write-tier, shell-tier and workflow desktop tools above, plus
 *  `ask_user` so the panel can present choices. The rest of the desktop toolset
 *  stays out: `install`, `memory_save`, planning/delegation (`spawn_agent`,
 *  `create_plan`, …), and the desktop `browser` (separate Playwright browser). */
export const PAGE_SESSION_ALLOWED_TOOLS: readonly string[] = [
  ...PAGE_TOOL_NAMES,
  ...PAGE_SESSION_READ_TOOLS,
  ...PAGE_SESSION_WRITE_TOOLS,
  ...PAGE_SESSION_EXEC_TOOLS,
  ...PAGE_SESSION_WORKFLOW_TOOLS,
  'ask_user',
]
