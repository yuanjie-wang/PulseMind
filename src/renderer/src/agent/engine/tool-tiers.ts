/**
 * Tool name → approval tier (PLAN-browser-extension §3.4.2.1).
 *
 * Before this file, the engine's *dispatch grouping* and its *approval tier*
 * were the same thing: `READ_TIER_TOOLS` / `WRITE_TIER_TOOLS` decided both
 * which executor a call went to and whether the ladder held it. That works
 * only while every tool belongs to one of the file/shell families — the page
 * tools belong to neither (they drive a browser tab), so classifying them by
 * the old sets would route `page_click` into the file-write path.
 *
 * `tierOfTool` answers the approval question alone. `READ_TIER_TOOLS` /
 * `WRITE_TIER_TOOLS` stay as the dispatch classification; the page family is
 * dispatched by `isPageTool` instead. The two must not be conflated again.
 */
import type { SandboxToolTier } from '../../../../shared/sandbox/policy'
import { PAGE_READ_TOOL_NAMES, isPageTool } from '../../../../shared/agent-protocol/page-tools'
import { STAGE_FINISH_TOOL } from '../../../../shared/workflow/finish-tool'

/** Built-in tools that only look — the file-read family. */
export const READ_TIER_TOOLS = new Set([
  'read',
  'list_dir',
  'find',
  'search',
  'code_index',
  'git_status',
  'git_diff',
  'git_log',
  'git_worktree_list',
  'office_inspect',
  'office_read',
  'office_search',
  'ocr',
])
/** Built-in tools that change the workspace on disk. */
export const WRITE_TIER_TOOLS = new Set(['write', 'edit', 'git_commit', 'git_restore', 'git_worktree_add', 'office_edit', 'office_export', 'export_document']) // export_document: retired name (→ office_export) kept for hydrated transcripts' card display

/** Tier of a page tool, or null when the name is not one. `page_execute_js`
 *  runs arbitrary code in the page, so it sits on the exec rung (held at
 *  'always-ask'); the rest are ordinary page writes. */
export function pageToolTier(name: string): SandboxToolTier | null {
  if (!isPageTool(name)) return null
  if (PAGE_READ_TOOL_NAMES.has(name)) return 'read'
  return name === 'page_execute_js' ? 'exec' : 'write'
}

/** 流式工具预执行族（2026-12-31；2027-01-01 加速三刀 B 扩到 serial 读组）：
 *  参数 JSON 在 LLM 流中闭合的瞬间可以提前开跑的调用。谓词与
 *  dispatchToolExecution 的分区逐字同源——
 *  · 'read'       READ_TIER_TOOLS → execReadOnlyTools（并行）
 *  · 'page-read'  page read      → execPageReadTools（并行）
 *  · 'webfetch'   webfetch       → execWebFetch（秒级网络抓取，加速三刀 B）
 *  · 'serial-read' exec_logs/exec_list/recall/tool_result_search →
 *                 execOtherTool（信任组读，加速三刀 B）
 *  write/exec 两档与 script/memory_save/stage_finish 依旧不预执行——
 *  前者是 M1 steer「丢弃在途 tool_use」语义成立的前提（已执行的写入不能凭空
 *  消失），后三者是副作用写/审批档/协议时序。返回 executor 家族名，
 *  null = 不预执行。 */
export type PreExecFamily = 'read' | 'page-read' | 'webfetch' | 'serial-read'
export const SERIAL_PREEXEC_TOOLS = new Set(['exec_logs', 'exec_list', 'recall', 'tool_result_search'])
export function preExecutableFamily(t: { name: string }): PreExecFamily | null {
  if (READ_TIER_TOOLS.has(t.name)) return 'read'
  if (isPageTool(t.name) && tierOfTool(t.name) === 'read') return 'page-read'
  if (t.name === 'webfetch') return 'webfetch'
  if (SERIAL_PREEXEC_TOOLS.has(t.name)) return 'serial-read'
  return null
}

/** The approval rung a tool sits on.
 *
 *  Deliberately NOT the whole story for the desktop groups: the system/memory/
 *  knowledge tools answer 'exec' here yet are never held, because they are
 *  dispatched as trusted groups rather than through the ladder (a pre-existing
 *  exemption — `browser` AND `webfetch` are among them, see execution-flow's
 *  isSystemTool and the requiresApproval note in shared/sandbox/policy.ts).
 *  Net effect: network egress runs unattended at every approval level. Use
 *  this for page tools, which have no such exemption, and for display.
 *  `exec_logs`/`exec_list` answer 'read' for the same reason they are NOT in READ_TIER_TOOLS:
 *  that set selects the *executor* (the native file reader), while its dispatch
 *  goes through execOtherTool — the tier here is the approval/display answer
 *  only (PLAN-coding-contract P0-3 #14). `finish_stage` rides the same arm
 *  (2026-11-11): it is dispatched by the stage-finish executor, never held
 *  (an unattended pipeline stage has no user to approve its own completion),
 *  and it touches no file. */
export function tierOfTool(name: string): SandboxToolTier {
  const page = pageToolTier(name)
  if (page) return page
  if (name === 'exec_logs' || name === 'exec_list' || name === STAGE_FINISH_TOOL) return 'read'
  if (READ_TIER_TOOLS.has(name)) return 'read'
  if (WRITE_TIER_TOOLS.has(name)) return 'write'
  return 'exec'
}
