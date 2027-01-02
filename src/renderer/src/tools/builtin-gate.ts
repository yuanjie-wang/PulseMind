/**
 * Gate metadata for gated built-in tools (git / memory / office / browser /
 * web / skills / file).
 *
 * Mirrors the per-server granularity of MCP tools: each built-in category is a
 * pseudo-server (serverId `builtin:<category>`) with a compact static summary,
 * so pick_tool treats built-ins exactly like MCP servers.
 *
 * Since PLAN-lazy-tool-call (2026-12-20) the summary is also the category's
 * INDEX ROW in pick_tool's description — one line the model sees in every
 * request — so it carries deterministic text only (constraint C1: the row sits
 * in the tools block, and one volatile byte there re-bills the whole cached
 * prefix). The lazy tools themselves never enter the tools array: their
 * schema and manual arrive through a pick_tool help result, the call goes
 * through `call`.
 *
 * A category needs an entry only when it has gated members. `file` has one
 * since `ocr` turned lazy (the rest of `file` — read/write/edit/list_dir/
 * search/find — is always-on and not listed); `memory` since `memory_save`
 * turned lazy (recall and tool_result_search stay direct). The extension-only
 * page_* family is not a desktop category at all — it is not in the registry,
 * so pick_tool can neither list nor load it.
 */

export const BUILTIN_CATEGORY_SUMMARIES: Record<string, string> = {
  git: 'Git operations: status, diff, log, commit, restore, worktrees (list/create) — branch/commit/merge workflows',
  memory: 'Save a memory page about the user (searching is the direct tool recall)',
  // The office family split out of `file` (2026-11-08 分类裁定): `file` is the
  // always-on fs core; every office tool is lazy under `builtin:office`.
  office: 'Office documents: read/inspect/edit .docx/.xlsx/.pptx in place, export deliverables (.docx/.xlsx/.csv/.pptx/.pdf)',
  browser: 'Drive the built-in browser: tabs, DOM snapshots, clicks, typing, screenshots',
  web: 'Fetch a URL and return its content as text — web pages, API responses',
  skills: 'Install a skill (from a SKILL.md) or an MCP server (from a config)',
  file: 'Recognize text in an image file (OCR)',
}

/** One-line, default-visible constraint for the lazy tools whose manual used
 *  to sit in the system prompt of every request (PLAN-lazy-tool-call §5.8,
 *  user ruling ④: behavioral manuals ride the help result too). The help
 *  result arrives AFTER the model decided to load the tool — too late to
 *  redirect it — so the one line that steers the decision rides the index row
 *  instead, next to the tool name. Only what still needs the model's judgment
 *  is here; rules the engine enforces are not repeated (memory_save's
 *  100-character cap is enforced at executors/domain-tools.ts). If one of
 *  these constraints stops holding in practice, the single-tool fallback is
 *  to flip that tool's `availability` back — its manual then returns to the
 *  resident Tool Protocols. */
export const BUILTIN_LAZY_NOTES: Record<string, string> = {
  browser:
    'only for login state, multi-step interaction or pixel judgment — static read-only pages: webfetch; an already-open page: tab.readText()',
  memory_save:
    'about the user only, never a task recap — fact / preference: one line of at most 100 characters',
  ocr:
    'only when exact text, tables or coordinates matter — you can already see attached images',
}

export const builtinCategoryServerId = (category: string): string => `builtin:${category}`

export const isBuiltinServerId = (serverId: string): boolean => serverId.startsWith('builtin:')
