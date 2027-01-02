/**
 * 计划模式（2026-12-31）：只读规划门禁。
 *
 * 工具数组是会话常量（PLAN-lazy-tool-call C1）：为保 system→tools→messages
 * 前缀缓存，计划模式开关**不**过滤 collectEnabledTools 的 schema——所有拦截
 * 都发生在执行派发层（execution-flow）：被拦截的工具立即结算为一条带指引的
 * 错误 tool_result，不进入审批梯子、不 park awaiting_approval，循环照常继续
 * 让模型把计划写完。
 *
 * 白名单是封闭集合而不是黑名单：未知工具（MCP 连接器、未来新增工具）默认
 * 视为有副作用，必须显式加入 PLAN_MODE_ALLOWED_TOOLS 才可在计划模式使用。
 * `browser`、`install`、`spawn_agent`、`memory_save` 及全部 write/exec 档
 * 工具因此一律被拦截。
 */
import { READ_TIER_TOOLS } from './tool-tiers'
import { PAGE_READ_TOOL_NAMES } from '../../../../shared/agent-protocol/page-tools'
import { STAGE_FINISH_TOOL } from '../../../../shared/workflow/finish-tool'

/** 计划模式允许的全部工具名。read 档 + page 只读 + 联网取资料 + 用户提问 +
 *  记忆/技能召回 + 计划管理工具 + 进程日志读取 + 阶段完成协议。 */
export const PLAN_MODE_ALLOWED_TOOLS: ReadonlySet<string> = new Set<string>([
  ...READ_TIER_TOOLS,
  ...PAGE_READ_TOOL_NAMES,
  'webfetch',
  'ask_user',
  'recall',
  'tool_result_search',
  'pick_skill',
  'pick_tool',
  'create_plan',
  'advance_plan',
  'todo_write',
  'create_sub_plan',
  'exec_logs',
  'exec_list',
  STAGE_FINISH_TOOL,
])

/** 计划模式是否拦截该工具调用。未知名字一律拦截。 */
export function isPlanModeBlockedTool(name: string): boolean {
  return !PLAN_MODE_ALLOWED_TOOLS.has(name)
}

/** 被拦截调用的 tool_result 文本：告诉模型「这是计划模式的硬边界，不要重试、
 *  不要绕过，继续只读调研并把计划写在回复里」。 */
export function planModeBlockedToolMessage(name: string): string {
  return `Plan mode is active: tool "${name}" is unavailable because it can change files or external state. Do not retry this call or work around it with another tool. Continue read-only investigation and present a concrete implementation plan in your final reply; the user will approve it and turn off plan mode before any changes are made.`
}

/** 状态块里的计划模式协议（逐回合、可随时开关 → 只进 state block，绝不进
 *  cached core prompt）。clock 段仍保持最后。 */
export const PLAN_MODE_PROMPT_SECTION = `## Plan Mode (Read-only)
- Plan mode is ON. No file writes, commands, package installs, or other state-changing tool calls are allowed right now.
- Investigate with read-only tools (read, search, find, list_dir, code_index, git read commands, webfetch, etc.). If a tool is unavailable, do not retry it and do not try to bypass the restriction through another tool.
- Then reply with a concrete implementation plan in your final message: the goal, ordered steps, files to touch, risks, and how to verify. Do not make changes yet.
- The user reviews the plan; once they approve it, plan mode turns off and you can start executing.`
