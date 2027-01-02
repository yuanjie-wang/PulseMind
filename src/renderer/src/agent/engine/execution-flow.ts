/**
 * Tool execution lifecycle (PLAN-0.3.5 refactor, split 4/5): tool approval /
 * rejection, terminal process kill and pause/resume/stop flows, extracted from
 * AgentEngine with a back-reference to the owning engine.
 */
import { getHost } from '../host'
import { getCachedMcpServers } from '../mcp-cache'
import { addTruncatedResults, validateToolParams } from './result-ingestion'
import { unwrapLazyCalls } from './lazy-call'
import { generateMsgId, classifyStopReason } from '../agent-utils'
import type { ToolUseBlock, ContentBlock, AgentMessage, ToolResultBlock } from '../../types/agent'
import { buildCommandFromSkillInput, detectShellFileWrite, shellFileWriteRejection } from '../command-builder'
import { installTypeOf } from '../executors/install-tool'
import { safeInvoke, safeInvokeObserver, editToolTargetPaths } from '../agent-utils'
import { TOOL_PARAM_LIMITS, MAX_LIVE_OUTPUT_CHARS, EXEC_AUTO_BACKGROUND_MS } from './engine-constants'
import { READ_TIER_TOOLS, WRITE_TIER_TOOLS, tierOfTool } from './tool-tiers'
import { isPlanModeBlockedTool, planModeBlockedToolMessage } from './plan-mode'
import { capabilityRejection } from './tool-policy'
import { isPageTool } from '../../../../shared/agent-protocol/page-tools'
import { STAGE_FINISH_TOOL } from '../../../../shared/workflow/finish-tool'
import { backgroundStartNote } from '../../../../shared/background-notice'
import { backgroundTimeoutMsFromSeconds } from '../../../../shared/background-timeout'
import { requiresApproval } from '../../../../shared/sandbox/policy'
import { isProjectInstructionsPath } from '../system-prompt-builder'
import type { SandboxToolTier } from '../../../../shared/sandbox/policy'
import { commandAllowlistKey, commandMatchesAllowlist } from '../../../../shared/sandbox/command-allowlist'
import { registerForegroundExec, unregisterForegroundExec, armAutoBackground } from '../executors/foreground-exec'
import type { EngineCore } from './engine-core'
import type { PulseHost } from '../host/types'
import { releaseQueuedSubAgents, subAgentBudgetKey } from './subagent-limiter'
import { stampTurnDuration, isWaitingOnUserStatus } from './turn-clock'
import { beginTerminalSpan } from '../terminal-span'

/** Built-in tools that only look — the 'read' tier, never gated.
 *  `built-in-tools.ts` holds the definitions; the approval ladder needs the
 *  membership test at three sites (dispatch, gate, approve). The sets
 *  themselves live in tool-tiers.ts, next to `tierOfTool`. */

/** The trusted memory group's membership — ONE list shared by the dispatch
 *  partition (isMemoryTool below) and approveTool's release routing. A drifted
 *  third copy in approveTool once missed a member: exactly the copy-drift
 *  accident the dispatch-side comment warns about, so the list lives once,
 *  here. */
const MEMORY_GROUP_TOOL_NAMES = ['recall', 'memory_save', 'tool_result_search']

/** Swap one tool_use block for a restamped replacement inside the message that
 *  owns it (the stream's just-appended assistant message). Engine-side the
 *  contentBlocks array is edited in place — every diff consumer keys on message
 *  id / block id, or on the content signature, and the BLOCK object swap is
 *  exactly what makes that signature change. */
function swapToolUseBlock(messages: AgentMessage[], oldBlock: ToolUseBlock, newBlock: ToolUseBlock): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = messages[i].contentBlocks
    if (!blocks) continue
    const idx = blocks.indexOf(oldBlock)
    if (idx === -1) continue
    blocks[idx] = newBlock
    return
  }
}

/** 提问不停车（2027-01-01）收尾三态的判定助手：该 tool_use 是否已有**真实**
 *  结果（reconcile 合成的 `_synthetic` 占位不算——真答案落地时会原位替换掉它）。
 *  只读扫描，end-turn 每挂起 id 跑一次，转录量级下可忽略。 */
function hasRealToolResult(messages: AgentMessage[], toolUseId: string): boolean {
  for (const msg of messages) {
    for (const b of msg.contentBlocks) {
      if (b.type === 'tool_result' && b.tool_use_id === toolUseId && (b as ToolResultBlock)._synthetic !== true) return true
    }
  }
  return false
}

function findToolUseBlockIn(messages: AgentMessage[], toolUseId: string): ToolUseBlock | null {
  for (const msg of messages) {
    for (const b of msg.contentBlocks) {
      if (b.type === 'tool_use' && b.id === toolUseId) return b as ToolUseBlock
    }
  }
  return null
}

export class ExecutionFlow {
  constructor(private engine: EngineCore) {}

  /** The tiers this engine's approval mode holds back for the user to confirm.
   *  A sub-agent run is unattended, so it holds nothing at all. */
  private heldTiers(): Set<SandboxToolTier> {
    const held = new Set<SandboxToolTier>()
    if (this.engine.spawnSystemPrompt || this.engine.isSpawnedSubAgent || this.engine.opts.sessionRole === 'subagent') return held
    // The fallback is deliberately 'auto', NOT DEFAULT_APPROVAL_MODE: it covers
    // engines with NO user to answer a hold (a sub-agent inheriting an unset
    // parent / a derived session that pins its own level — see
    // AgentEngineOptions.approvalMode). A hold nobody can release is worse
    // than an auto-run; every user-facing constructor passes an explicit level.
    const mode = this.engine.opts.approvalMode ?? 'auto'
    if (requiresApproval(mode, 'write')) held.add('write')
    if (requiresApproval(mode, 'exec')) held.add('exec')
    return held
  }

  /** 计划模式下被硬拦截的调用 id 集（非计划模式为空集）。标记阶段与派发
   *  阶段共用这一谓词——同审批梯子分区「两处永不失配」的契约：计划模式的
   *  拦截不是等待审批，而是立即结算为 blocked 错误结果，因此既不能进
   *  heldTools，也不能（在 always-ask 下）被审批梯子扣留 park。子代理同样
   *  受门禁（与 heldTiers 不同，这里不因 spawnSystemPrompt 跳过）。 */
  private planBlockedIds(tools: ToolUseBlock[]): Set<string> {
    const ids = new Set<string>()
    if (!this.engine.opts.planMode) return ids
    for (const t of tools) if (isPlanModeBlockedTool(t.name)) ids.add(t.id)
    return ids
  }

  /** 缺省的打断措辞（stop/pause 等既有语义不变）。steer-into-batch（加速三刀
   *  C）传入 steer 专属文案——模型读到「被转向中断」才知道新指令在下面。 */
  static readonly DEFAULT_INTERRUPT = {
    outputMarker: '[killed by user]',
    resultText: 'Command execution was terminated before exit (killed by session cleanup).',
  }

  cleanup(interrupt: { outputMarker: string; resultText: string } = ExecutionFlow.DEFAULT_INTERRUPT): void {
    // Order is kill → settle → unbind, and each step is load-bearing
    // (2026-10-24 harness review B7): the killed process's exit event arrives
    // asynchronously over IPC, so a cleanup that unbound the terminal listeners
    // FIRST left that exit unconsumed — the block spun 执行中 forever and its
    // id never left pendingToolIds (approving a second held call mid-run killed
    // the first command and wedged the whole batch in 'executing'; a
    // stop/pause mid-command left a permanently-spinning card). We kill, settle
    // the killed call's block HERE, and only then unbind — the later exit
    // event lands on a stopped span and is dropped deterministically, the
    // duplicate result on the already-settled id is swallowed by addToolResult's
    // duplicate guard.
    const pid = this.engine.executingProcessId
    const killedToolUseId = this.engine.executingToolUseId
    this.engine.executingProcessId = null
    this.engine.executingToolUseId = null
    if (pid) {
      try { this.engine.getHost().killCommand(pid) } catch { /* already dead */ }
    }
    this.engine.terminalCleanups.forEach((fn: () => void) => { try { fn() } catch { /* ignore */ } })
    this.engine.terminalCleanups = []
    if (pid && killedToolUseId) {
      const block = this.findToolBlock(killedToolUseId)
      // 'running' only: a block the onExit/onError handler already settled
      // cleared the pid fields, so this path can only see a genuinely
      // in-flight command.
      if (block && block.status === 'running') {
        block.status = 'completed'
        block.exitCode = -1
        block.output = `${block.output || ''}\n${interrupt.outputMarker}`.trimStart()
        this.engine.notify()
        this.engine.addToolResult(killedToolUseId, interrupt.resultText, true)
      }
    }
  }


  approveTool = async (toolUseId: string, alwaysAllow?: boolean): Promise<void> => {
    // No apiKey gate: approving releases a TOOL execution, and since every
    // engine is main-hosted the LLM stream rides the api-proxy's own profile
    // resolution — `opts.apiKey` is legitimately empty for local providers
    // (ollama/LM Studio), and the old silent return here left such sessions
    // parked on awaiting_approval with a dead button (the renderer-engine-era
    // guard survived the M1.4 move). Missing-block and execution failures
    // still settle loudly below.

    let targetBlock: ToolUseBlock | undefined
    for (const msg of this.engine.messages) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'tool_use' && block.id === toolUseId) { targetBlock = block; break }
      }
      if (targetBlock) break
    }
    if (!targetBlock) { this.engine.agentStatus = { status: 'error', error: 'Tool use block not found' }; this.engine.notify(); return }

    const capabilityFailure = capabilityRejection(targetBlock.name, this.engine.opts)
    if (capabilityFailure) {
      targetBlock.status = 'completed'
      targetBlock.exitCode = -1
      if (isWaitingOnUserStatus(this.engine.agentStatus.status)) this.engine.agentStatus = { status: 'streaming' }
      this.engine.addToolResult(toolUseId, capabilityFailure, true)
      this.engine.notify()
      return
    }

    // 计划模式门禁（2026-12-31）：这次调用可能是在切到计划模式之前被审批梯子
    // 扣留的。切到计划模式后放行不得执行改文件/执行类工具——按计划模式的硬
    // 拦截结算（同 dispatch 的 blocked 臂），旧审批卡不能绕过门禁。
    if (this.engine.opts.planMode && isPlanModeBlockedTool(targetBlock.name)) {
      targetBlock.status = 'completed'
      targetBlock.exitCode = -1
      // addToolResult 的批尾会清掉 pending 并续跑下一轮；先把停车的
      // awaiting_approval 解掉，否则 continueLoop 早退（stop/cancel）时界面会
      // 一直挂着一张已结算的旧审批卡（同 ask_user 回答后的等待态翻转）。
      if (isWaitingOnUserStatus(this.engine.agentStatus.status)) this.engine.agentStatus = { status: 'streaming' }
      this.engine.addToolResult(toolUseId, planModeBlockedToolMessage(targetBlock.name), true)
      this.engine.notify()
      return
    }

    targetBlock.status = 'running'; this.engine.notify()
    this.engine.agentStatus = { status: 'executing', toolUseId }; this.engine.notify()

    const memoryTools: string[] = MEMORY_GROUP_TOOL_NAMES
    if (memoryTools.includes(targetBlock.name)) {
      await this.engine.toolExecutor.execOtherTool(targetBlock)
      return
    }
    // office_inspect / office_read / office_search are read-tier workspace
    // tools — they can no longer be held (reads never wait), but the branch
    // keeps an approval release from ever reaching the shell default below
    // (the H10 trap, same shape as page tools).
    if (targetBlock.name === 'office_inspect' || targetBlock.name === 'office_read' || targetBlock.name === 'office_search') {
      await this.engine.toolExecutor.execWorkspaceTool(targetBlock)
      return
    }
    // A held write reaches the executor from here (the gate skipped it in
    // dispatchToolExecution); the git tools run through execFile there, so they
    // must not fall through to the shell path below.
    if (WRITE_TIER_TOOLS.has(targetBlock.name)) {
      await this.engine.toolExecutor.execWorkspaceTool(targetBlock)
      return
    }
    if (this.engine.mcpToolOwner.has(targetBlock.name)) {
      await this.engine.toolExecutor.execMCPTool(targetBlock)
      return
    }
    if (targetBlock.name === 'spawn_agent') {
      await this.engine.toolExecutor.execSpawnAgent(targetBlock)
      return
    }
    // A page tool reaches the executor from here too (the ladder held it in
    // dispatchToolExecution). Without this branch it would fall through to the
    // shell default below and be run as a command.
    if (isPageTool(targetBlock.name)) {
      await this.engine.toolExecutor.execPageTool(targetBlock)
      return
    }
    // install 的 MCP 分支被 exec 档扣留（audit 2026-10-10 #1）——放行后从这
    // 里进执行器；没有这行它会掉进下面的 shell 默认路径被当命令执行。
    if (targetBlock.name === 'install') {
      await this.engine.toolExecutor.execInstall(targetBlock)
      return
    }

    // script（PLAN-code-mode）按 exec 档整脚本一张卡——放行路直达 execScript，
    // 不能掉进下面的 shell 默认路径（buildCommandFromSkillInput 会把 {code}
    // 当命令构造）。「本会话总是允许脚本」与 exec 同款入会话白名单。
    if (targetBlock.name === 'script') {
      if (alwaysAllow) {
        try { await getHost().addExecAllowlist('script-mode') } catch { /* no session context — plain approval */ }
      }
      await this.engine.toolExecutor.execScript(targetBlock)
      return
    }

    // 后台进程族（dogfood 2026-11-29 项 3 复跑）：exec_kill 是 exec 档、会被
    // 持卡，而放行路径原先没有它的分支——{pid} 掉进下面的 shell 默认路径，
    // buildCommandFromSkillInput 的 default 臂吐出
    // `echo "Unrecognized tool: exec_kill (…)"`（Exit 0），一次真实的 kill
    // 变成静默成功的假回执。与 P1 同一缺陷类：放行路能力 ≠ 自动路能力。
    // 三条都回到自动路的同一实现（execSkillCommand 的 exec_list/exec_logs/
    // exec_kill 臂）；exec_logs/exec_list 是 read 档、正常不会被持卡，这里
    // 是防御——任何审批模式放行它们都不得走 shell。
    if (targetBlock.name === 'exec_list' || targetBlock.name === 'exec_logs' || targetBlock.name === 'exec_kill') {
      await this.engine.toolExecutor.execOtherTool(targetBlock)
      return
    }

    // ask_user — no tool_result yet, wait for respondToTool
    if (targetBlock.name === 'ask_user') {
      targetBlock.status = 'running'; this.engine.notify(); return
    }

    // Shell execution (default)
    // File-write gate (2026-10-27): the auto path gates inside
    // execSkillCommand; this is the released-call path, and the SAME raw
    // input gets the SAME scan — approval releases execution, it does not
    // launder a command the gate would have refused.
    if (typeof targetBlock.input?.command === 'string' && targetBlock.input.command.trim()) {
      const trip = detectShellFileWrite(targetBlock.input.command)
      if (trip) {
        const msg = shellFileWriteRejection(trip)
        targetBlock.exitCode = 1
        targetBlock.status = 'completed'
        targetBlock.output = msg
        this.engine.addToolResult(toolUseId, msg, true)
        this.engine.notify()
        return
      }
    }
    const platform = this.engine.opts.platformInfo?.platform || ''
    const command = buildCommandFromSkillInput(targetBlock.name, targetBlock.input || {}, platform, this.engine.opts.platformInfo?.ripgrepPath)
    const cwd = String(targetBlock.input.cwd || '')

    const beforeToolCtx = await safeInvoke(this.engine.opts.hooks?.beforeTool, { toolUseId, toolName: targetBlock.name, toolInput: targetBlock.input, command, cwd }, 'beforeTool')
    const resolvedCommand = beforeToolCtx.command; const resolvedCwd = beforeToolCtx.cwd
    if (!resolvedCommand.trim()) { this.engine.addToolResult(toolUseId, 'Tool execution was blocked by beforeTool hook (empty command).', true); return }

    this.cleanup()
    let outputBuffer = ''
    let terminalErrorReceived = false

    // 「本会话总是允许」(P0-2 #7): the click that approves this call may also
    // narrow the rest of the session — store the command's stable prefix in the
    // session context so the ladder (handleToolUseResponse / dispatchToolExecution)
    // stops holding matching commands. The allowlist lives main-side; failures
    // degrade to a plain one-shot approval.
    if (alwaysAllow) {
      const key = commandAllowlistKey(resolvedCommand)
      if (key) {
        try { await getHost().addExecAllowlist(key) } catch { /* no session context or old host — plain approval */ }
      }
    }

    // Background spawn (dogfood 2026-11-29 项 3): a RELEASED `exec
    // {background:true}` used to fall through to the foreground executeCommand
    // below and hold the loop for the whole wall clock (900s) — the auto path
    // (execSkillCommand in executors/domain-tools.ts) has had this arm all
    // along, so approving the same input changed what it did. Same envelope as
    // that arm: register the pid in the ledger, settle inline with the start
    // note, let addToolResult's tail continue the loop. The file-write gate
    // above stays FIRST — approval releases execution, and `background: true`
    // buys no bypass of that scan either.
    if (targetBlock.input?.background === true) {
      try {
        const bgTimeoutMs = backgroundTimeoutMsFromSeconds(targetBlock.input.timeout)
        const { pid } = bgTimeoutMs !== undefined
          ? await getHost().executeBackground(
              resolvedCommand,
              resolvedCwd || undefined,
              this.engine.opts.conversationId,
              typeof targetBlock.input?.name === 'string' ? targetBlock.input.name : undefined,
              bgTimeoutMs,
            )
          : await getHost().executeBackground(
              resolvedCommand,
              resolvedCwd || undefined,
              this.engine.opts.conversationId,
              typeof targetBlock.input?.name === 'string' ? targetBlock.input.name : undefined,
            )
        this.engine.registerBackgroundCommand(pid, String(targetBlock.input?.name || resolvedCommand))
        targetBlock.exitCode = 0
        targetBlock.status = 'completed'
        targetBlock.backgroundPid = pid
        const note = bgTimeoutMs !== undefined ? backgroundStartNote(pid, 'started', bgTimeoutMs) : backgroundStartNote(pid, 'started')
        targetBlock.output = note
        this.engine.addToolResult(toolUseId, note, false)
      } catch (err) {
        targetBlock.exitCode = -1
        targetBlock.status = 'completed'
        const msg = `Error: ${err instanceof Error ? err.message : 'Failed to start background process'}`
        targetBlock.output = msg
        this.engine.addToolResult(toolUseId, msg, true)
      }
      this.engine.notify()
      return
    }

    // Terminal events broadcast by channel, so another engine's concurrent
    // process delivers here too (PLAN-parallel-experts T7): the span filters
    // by processId and parks the pre-pid window instead of consuming it.
    const span = beginTerminalSpan(getHost(), {
      onOutput: d => {
        outputBuffer += d.data
        // Live-output cap (MAX_LIVE_OUTPUT_CHARS): a runaway process must not
        // grow the block (and main-process memory) without bound. Head-kept —
        // the same slice the session-manager wire cap already shows the
        // renderer, so past the cap the frozen head also freezes the
        // tool_status diff signature and the per-tick updates stop.
        if (outputBuffer.length > MAX_LIVE_OUTPUT_CHARS) outputBuffer = outputBuffer.slice(0, MAX_LIVE_OUTPUT_CHARS)
        targetBlock!.output = outputBuffer; this.engine.notifyCoalesced()
      },
      onExit: d => {
        unregisterForegroundExec(toolUseId)
        targetBlock!.exitCode = d.code; targetBlock!.status = 'completed'; this.engine.executingProcessId = null; this.engine.executingToolUseId = null; this.cleanup(); this.engine.notify()
        // PLAN-lazy-tool-call §13-A: the released path keeps the raw live
        // buffer, so the shell's post-command cwd rides a one-line note
        // (only when the host reports it — mocks omit cwd and keep the
        // bare string the tests pin).
        const releasedOut = `${outputBuffer || '(no output)'}${d.cwd ? `\n[cwd: ${d.cwd}]` : ''}`
        this.engine.addToolResult(toolUseId, releasedOut, d.code !== 0)
        // Verify-streak reset for the RELEASED path (2026-10-27 验证闭环): an
        // approved verification run clears the source-edit streak exactly like
        // the auto path's execSkillCommand does — the model verified, it just
        // needed the user's blessing. resolvedCommand is what actually ran
        // (the beforeTool hook may have rewritten it). Optional call: the
        // concrete ToolExecutor always has it, but test fakes may not.
        this.engine.toolExecutor.noteVerifyExec?.(resolvedCommand)
      },
      onError: d => {
        if (terminalErrorReceived) return; terminalErrorReceived = true
        unregisterForegroundExec(toolUseId)
        targetBlock!.exitCode = -1; targetBlock!.status = 'completed'; this.engine.executingProcessId = null; this.engine.executingToolUseId = null; targetBlock!.output = d.message; this.cleanup(); this.engine.notify()
        this.engine.addToolResult(toolUseId, `Error: ${d.message}`, true)
      },
    })
    span.start()
    this.engine.terminalCleanups = [() => span.stop()]

    try {
      const timeoutMs = targetBlock.input.timeout != null ? Number(targetBlock.input.timeout) * 1000 : undefined
      // Same shell key as the auto path (review P0-1): an approved command's
      // cd/export must land in the SAME persistent shell the auto-run commands
      // use, or the session's state forks between the two dispatch sites.
      const processId = await getHost().executeCommand(resolvedCommand, resolvedCwd || undefined, timeoutMs, this.engine.opts.conversationId)
      this.engine.executingProcessId = processId
      this.engine.executingToolUseId = toolUseId
      span.claim(processId)
      // Promotion handle (PLAN-background-tasks A): the approve-released exec
      // parks no promise — its loop continuation is the onExit tail — so a
      // 转入后台 click settles INLINE via promoteReleasedTool below. The
      // resolved command rides the closure so the background settle can file
      // the task name into the engine's ledger (PLAN-background-tasks D).
      registerForegroundExec(toolUseId, {
        processId,
        promote: (reason = 'user') => { this.promoteReleasedTool(toolUseId, resolvedCommand, reason) },
      })
      // 自动转后台（加速三刀 A「5 秒规则」）：与自动路径同款定时器——审批
      // 放行的长命令同样不该卡死回合；reason 透传给 note 措辞（auto ≠ 手动）。
      armAutoBackground(toolUseId, EXEC_AUTO_BACKGROUND_MS)
    } catch (err) {
      span.stop()
      targetBlock.status = 'completed'; targetBlock.exitCode = -1; targetBlock.output = `Error: ${err instanceof Error ? err.message : 'Failed'}`
      this.cleanup(); this.engine.notify()
      this.engine.addToolResult(toolUseId, targetBlock.output, true)
    }
  }


  /** 运行中「转入后台」on the approve-released path (PLAN-background-tasks A).
   *  This path has no parked promise — the loop continues from the span's
   *  onExit tail — so promotion settles the block INLINE: stop the span, move
   *  the process to the pid-keyed background channels, settle with the SAME
   *  background envelope a `background: true` spawn uses, and let
   *  addToolResult's tail continue the loop exactly as an exit would. Returns
   *  false when this tool is not the engine's in-flight released command (the
   *  auto path owns the registry hit in that case). */
  promoteReleasedTool = (toolUseId: string, command?: string, reason: 'user' | 'auto' = 'user'): boolean => {
    const processId = this.engine.executingProcessId
    const ownedToolUseId = this.engine.executingToolUseId
    if (!processId || ownedToolUseId !== toolUseId) return false
    const block = this.findToolBlock(toolUseId)
    if (!block || block.status !== 'running') return false
    unregisterForegroundExec(toolUseId)
    // The span and the scalar die together — no further terminal event for
    // this processId may settle the already-settled block.
    this.engine.terminalCleanups.forEach((fn: () => void) => { try { fn() } catch { /* already gone */ } })
    this.engine.terminalCleanups = []
    this.engine.executingProcessId = null
    this.engine.executingToolUseId = null
    block.status = 'completed'
    void getHost().promoteToBackground(processId)
      .catch(() => null)
      .then((promoted) => {
        if (promoted && promoted.pid > 0) {
          // 任务名入台账（PLAN-background-tasks D）：模型给的短名优先，命令经
          // promote 闭包从 dispatch 点带过来；都拿不到回落 block 的原始输入
          // （诚实降级）。
          const rawInput = block.input as { name?: string; command?: string } | undefined
          this.engine.registerBackgroundCommand(promoted.pid, String(rawInput?.name || command || rawInput?.command || ''))
          block.exitCode = 0
          block.backgroundPid = promoted.pid
          const note = backgroundStartNote(promoted.pid, reason === 'auto' ? 'auto' : 'promoted')
          block.output = note
          this.engine.addToolResult(toolUseId, note, false)
        } else {
          // The process ended (or could not be adopted) between the click and
          // the move — settle honestly instead of promising a background run.
          const msg = 'The command exited before it could be moved to the background.'
          block.exitCode = -1
          block.output = msg
          this.engine.addToolResult(toolUseId, msg, true)
        }
        this.engine.notify()
      })
    return true
  }

  rejectTool = (toolUseId: string): void => {
    for (const msg of this.engine.messages) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'tool_use' && block.id === toolUseId) { block.status = 'rejected'; break }
      }
    }
    this.engine.notify()
    this.engine.addToolResult(toolUseId, 'Command execution was rejected by the user.', true)
  }


  killTool = (toolUseId: string): void => {
    // A background block's kill goes through the pid channel (P0-3), NOT the
    // scalar below — the block settled long ago, so killing must reach the
    // session-registered pid instead of whatever foreground process (if any)
    // happens to be running now.
    const block = this.findToolBlock(toolUseId)
    const backgroundPid = (block as { backgroundPid?: number } | undefined)?.backgroundPid
    if (block && backgroundPid) {
      getHost().execKill(backgroundPid).catch(() => { /* already gone */ })
      const updated = `${block.output || ''}\n[killed by user]`
      block.output = updated
      this.engine.notify()
      this.engine.addToolResult(toolUseId, updated, false)
      return
    }
    // Background spawn_agent card: kill = cancel the live ledger task bound to
    // its sub-conversation (the tool block itself settled at spawn time).
    if (block && block.name === 'spawn_agent' && block.subConvId) {
      const task = [...(this.engine.backgroundAgentTasks?.values() ?? [])]
        .find((t) => t.subConversationId === block.subConvId && (t.status === 'queued' || t.status === 'running'))
      if (task && this.engine.cancelBackgroundTask?.(task.id)) return
    }
    if (this.engine.executingProcessId) { getHost().killCommand(this.engine.executingProcessId); this.engine.executingProcessId = null; this.engine.executingToolUseId = null }
    this.cleanup()
    for (const msg of this.engine.messages) {
      for (const blk of msg.contentBlocks) {
        if (blk.type === 'tool_use' && blk.id === toolUseId) { blk.status = 'completed'; blk.exitCode = -1; blk.output = '(killed by user)'; break }
      }
    }
    this.engine.notify()
    this.engine.addToolResult(toolUseId, 'Command execution was killed by the user.', true)
  }

  private findToolBlock(toolUseId: string): ToolUseBlock | undefined {
    for (const msg of this.engine.messages) {
      for (const block of msg.contentBlocks) {
        if (block.type === 'tool_use' && block.id === toolUseId) return block
      }
    }
    return undefined
  }

  /**
   * 冻结回合（cancelLoop——停止按钮的引擎落点——委托到这里；user ruling
   * 2026-09-29 体验回滚：单停止钮，不再有独立的 ⏸）。主循环与整棵专家树一起
   * 冻结——各自中止在飞的请求/进程、`isCancelled` 关闸、递归进入自己的子树——
   * 但 **completion 一律不结算**：派发方的 `await waitForCompletion()` 还挂着，
   * 并行槽位因此仍被持有，5s 存档定时器还在跑，排队等槽位的专家也不排空——
   * 恢复（resumeExecution）时它们照旧续跑/起跑。回合停进 `awaiting_continue`，
   * 确认条（SubAgentStopPrompt）的 继续执行 / 停止任务 从这里接手；真正结算
   * 整棵树的是 stopExecution 和 prepareTurn（输入了新消息）。
   */
  pauseExecution = (): void => {
    // The clock gets BOTH holds — the explicit pause() (user hold, survives a
    // status that would release it) and the awaiting_continue park via notify's
    // sync — because the pause now HAS a status of its own and both must agree.
    this.engine.turnClock.pause()
    this.engine.isCancelled = true
    this.engine.abortController?.abort()
    if (this.engine.currentRequestId) {
      // 记账到请求 id（不是只靠 isCancelled）：恢复若在本 rejection 的微任务
      // 之前清了旗，stream-runner 的 catch 仍能认出这是被冻结杀掉的旧请求
      // （见 EngineCore 的 cancelledRequestIds 注释与 stop-settles 测试钉住的竞态）。
      this.engine.cancelledRequestIds.add(this.engine.currentRequestId)
      getHost().apiAbortStream(this.engine.currentRequestId)
      this.engine.currentRequestId = null
    }
    this.cleanup()
    if (this.engine.executingProcessId) { getHost().killCommand(this.engine.executingProcessId); this.engine.executingProcessId = null }
    for (const subEngine of this.engine.activeSubAgents.values()) {
      subEngine.pauseExecution()
    }
    this.engine.streamingBlocks = []
    this.engine.pendingToolIds = new Set()
    this.engine.agentStatus = {
      status: 'awaiting_continue',
      ...(this.engine.activeSubAgents.size > 0 ? { subAgentCount: this.engine.activeSubAgents.size } : {}),
    }
    this.engine.notify()
  }

  /** Resume execution (reset cancelled state and restart loop) */
  resumeExecution = (): void => {
    for (const subEngine of this.engine.activeSubAgents.values()) {
      subEngine.resumeExecution()
    }
    this.engine.turnClock.resume()
    this.engine.isCancelled = false
    this.engine.loopCount = 0
    this.engine.pendingToolIds = new Set()
    this.engine.agentStatus = { status: 'idle' }
    this.engine.notify()
    // Resume takes the scheduler first (PLAN-plan-scheduler): a live attempt
    // owns the turn (true → nothing re-issued here, that attempt's drain
    // re-kicks), otherwise the ordinary continuation runs.
    setTimeout(() => { if (!this.engine.planScheduler.kick()) this.engine.continueLoopDetached('resume') }, 0)
  }

  /** Fully stop execution — 确认条的「停止任务」（dispose 走同一结算）。与
   *  cancelLoop（冻结）相反：结算整棵专家树（completion 落 aborted、槽位归还、
   *  排队者判 null）并以 idle 关闭回合。用户裁定 2026-09-29：停止先冻结出确认
   *  条，这里是不可逆出口之一（另一个是 prepareTurn 里输入了新消息）。 */
  stopExecution = (): void => {
    this.engine.isCancelled = true
    this.engine.abortController?.abort()
    if (this.engine.currentRequestId) {
      this.engine.cancelledRequestIds.add(this.engine.currentRequestId)
      getHost().apiAbortStream(this.engine.currentRequestId)
      this.engine.currentRequestId = null
    }
    // 提问不停车（2027-01-01）：并行窗口随停止作废——ask 卡维持转录现状，
    // 登记不清会让迟到的应答走进已作废窗口的记账分支。
    this.engine.parkedAskIds.clear()
    this.engine.parkedAskAnsweredIds.clear()
    this.cleanup()
    if (this.engine.executingProcessId) { getHost().killCommand(this.engine.executingProcessId); this.engine.executingProcessId = null }
    this.settleSubAgentTree(this.engine)
    // 排队等槽位的专家不能在用户按停止之后再起一个。
    releaseQueuedSubAgents(subAgentBudgetKey(this.engine.opts))
    // 结算类停止（2026-11-18）：NOW-marker 与回合同寿——停止后没有东西在跑，
    // spinner 与 IN PROGRESS 不得跨停止存活（见 PlanManager.clearCurrentMarker）。
    this.engine.planManager.clearCurrentMarker()
    // 停止也是终局（2026-11-19 结算即盖章）：「发送 → 停止点击」的运行段累计
    // 照盖（TurnClock 已排除等人的段落），否则最后一条 assistant 消息停在它
    // 自己那一轮的时长上，一个跑了十分钟后被叫停的回合显示 11s。终态词不盖：
    // stopReason 词汇表没有「被停止」，错误详情在 status.error 里，数据面不动。
    stampTurnDuration(this.engine.messages, this.engine.turnClock)
    this.engine.agentStatus = { status: 'idle' }
    this.engine.streamingBlocks = []
    this.engine.pendingToolIds = new Set()
    this.engine.resolveCompletionIfSpawned('aborted')
    this.engine.notify()
  }

  /**
   * 把整棵专家树的 completion 结算掉。cancelLoop（停止主对话，user ruling
   * 2026-09-29）与 stopExecution、dispose 都走这里。
   *
   * 每个被中止的专家若不结算 completion，会留下三样东西：永远不清理的 5s 存档
   * 定时器、永远不放回的并行槽位（本会话的五个槽位就此永久占死，之后所有专家
   * 只能排队）、以及最后一次 tick 之后没有落库的尾部消息。结算把 'aborted' 交
   * 回派发方的 `waitForCompletion`，三样一起清掉。
   *
   * 递归是必需的而不是保险：专家的 spawn 不受工具白名单限制，专家可以再派专家，
   * 而孙辈的派发挂在**子引擎**的 execSpawnAgent 上——只结算直接子代，孙辈的槽位
   * 照样泄漏。子引擎的 cancelLoop 是冻结（委托 pauseExecution，递归冻它自己的
   * 子树）且幂等，被遍历第二次时是安全的 no-op。
   */
  settleSubAgentTree(engine: EngineCore, includeBackground = false): void {
    for (const subEngine of [...engine.activeSubAgents.values()]) {
      subEngine.cancelLoop()
      this.settleSubAgentTree(subEngine, includeBackground)
      subEngine.resolveCompletionIfSpawned('aborted')
    }
    engine.activeSubAgents.clear()
    if (includeBackground && engine.backgroundSubAgents) {
      for (const subEngine of [...engine.backgroundSubAgents.values()]) {
        subEngine.cancelLoop()
        this.settleSubAgentTree(subEngine, true)
        subEngine.resolveCompletionIfSpawned('aborted')
      }
      engine.backgroundSubAgents.clear()
    }
  }


  /** True when the MCP server owning a tool has requireApproval enabled. */
  private mcpRequiresApproval(toolName: string): boolean {
    const serverId = this.engine.mcpToolOwner.get(toolName)
    if (!serverId) return false
    return getCachedMcpServers().find(s => s.id === serverId)?.config?.requireApproval === true
  }

  /**
   * The session's exec allowlist (P0-2 #5), read fresh per batch — the user can
   * add a prefix at any approval click, and this is the only channel the
   * partition and the dispatch share. Test hosts without the method (or a
   * call outside any session context) degrade to an empty allowlist.
   */
  private async execAllowlist(): Promise<string[]> {
    try {
      const host = this.engine.getHost() as PulseHost & { getExecAllowlist?: () => Promise<string[]> }
      return (await host.getExecAllowlist?.()) ?? []
    } catch {
      return []
    }
  }

  /** Whether a tool's resolved command carries a prefix from that allowlist. */
  private commandAllowlisted(t: ToolUseBlock, allowlist: string[]): boolean {
    if (allowlist.length === 0) return false
    // script（PLAN-code-mode）不走 shell 命令构造——它自己的白名单键是常量
    // 'script-mode'（「本会话总是允许脚本」第三键的存储值）。
    if (t.name === 'script') return allowlist.includes('script-mode')
    const command = buildCommandFromSkillInput(t.name, t.input || {}, this.engine.opts.platformInfo?.platform || '', this.engine.opts.platformInfo?.ripgrepPath)
    return commandMatchesAllowlist(command, allowlist)
  }

  /**
   * The write-tier partition, shared by the marking stage (handleToolUseResponse)
   * and the dispatch stage — the ladder and the executor must never disagree
   * about which writes run without asking. Three buckets:
   *  - `auto`    — runs now (tier not held);
   *  - `held`    — waits on the approval ladder (tier held);
   *  - `denied`  — a spawned sub-agent's instructions-file write: nobody can
   *    approve it (heldTiers holds nothing unattended and a hold nobody can
   *    release is worse than an auto-run), so the call settles as a flat
   *    rejection instead.
   * Instruction files are ordinary writes (user 2026-11-19 「放开改AGENTS.md的
   * 权限」): .pulsemind/AGENTS.md and the workspace-root AGENTS.md used to ride
   * a dedicated hold at every level (2026-10-27) with an /init-only grant
   * window around it (2026-11-11) — both are gone. The interactive gate is now
   * exactly the session's own approval mode ('always-ask' asks for any write,
   * an AGENTS.md edit included; '自主模式' lets it run free).
   * What keeps the injected-instructions channel from silent drift: the
   * prompt-side discipline (buildProjectInstructionsSection — append, never
   * reword; PulseMind-specific conventions route to the .pulsemind file) and
   * the sub-agent denial below.
   */
  private partitionWrites(tools: ToolUseBlock[]): { auto: ToolUseBlock[]; held: ToolUseBlock[]; denied: ToolUseBlock[] } {
    const out: { auto: ToolUseBlock[]; held: ToolUseBlock[]; denied: ToolUseBlock[] } = { auto: [], held: [], denied: [] }
    const wd = this.engine.opts.workspaceDir
    const tierHeld = this.heldTiers().has('write')
    for (const t of tools) {
      // editToolTargetPaths names the path one call writes — so an outer
      // instructions file cannot ride to disk inside a write/edit call.
      if (wd && this.engine.isSpawnedSubAgent && editToolTargetPaths(t.input).some((p) => isProjectInstructionsPath(p, wd))) {
        out.denied.push(t)
        continue
      }
      if (tierHeld) out.held.push(t)
      else out.auto.push(t)
    }
    return out
  }

  /** 派发侧的预执行结算（2026-12-31）：await 流中已启动的 executor promise
   *  （参数闭合时可能仍在途），然后把捕获的 hold 按 addToolResult 正常路径
   *  重放——为什么结果必须等到这里才能落地，见 EngineCore.preExecCaptures
   *  的注释。hold 未 done 的异常形态（executor 结算了却没经过 addToolResult）
   *  摘掉条目回落正常执行，保证结果一定落地。返回**本方法已重放**的 id 集合：
   *  调用方据此把已重放的调用从 executor 的 fresh 名单里滤出（条目在 settle
   *  内部即被摘除，事后读 map 判不了，必须用返回值）。 */
  private async settlePreExecuted(tools: ToolUseBlock[]): Promise<Set<string>> {
    const captures = this.engine.preExecCaptures
    const handled = new Set<string>()
    if (captures.size === 0) return handled
    for (const t of tools) {
      const entry = captures.get(t.id)
      if (!entry) continue
      try {
        await entry.promise
      } catch (err) {
        // 钩子侧的 .catch 已把框架级异常写进 hold；这里只兜 promise 链本身的意外。
        console.warn('[AgentEngine] pre-exec promise rejected at dispatch:', err instanceof Error ? err.message : err)
      }
      captures.delete(t.id)
      if (!entry.hold.done) {
        console.warn(`[AgentEngine] pre-exec hold unsettled for ${t.name} (${t.id}) — falling back to normal dispatch`)
        continue
      }
      handled.add(t.id)
      this.engine.addToolResult(t.id, entry.hold.content, entry.hold.isError, entry.hold.imageData, entry.hold.maxTokens, entry.hold.ui)
    }
    return handled
  }

  /** Categorize and execute tool_use blocks. Shared by normal path and oversized-param skip path. */
  private async dispatchToolExecution(tools: ToolUseBlock[]): Promise<void> {
    // 统一能力守卫（PLAN-subagent-unification M1）：main-only 工具、create_sub_plan
    // 能力、explore 只读策略在进入审批/槽位/计划修改之前立即结算失败，零副作用。
    const rejected: ToolUseBlock[] = []
    for (const t of tools) {
      const reason = capabilityRejection(t.name, this.engine.opts)
      if (reason) rejected.push(t)
    }
    if (rejected.length > 0) {
      const rejectedIds = new Set(rejected.map(t => t.id))
      for (const t of rejected) {
        t.status = 'completed'
        t.exitCode = -1
        this.engine.addToolResult(t.id, capabilityRejection(t.name, this.engine.opts) || 'Tool not permitted.', true)
      }
      tools = tools.filter(t => !rejectedIds.has(t.id))
      this.engine.notify()
    }
    // 计划模式门禁（2026-12-31）：被拦截的调用在进入任何执行器/审批分区前
    // 先结算为带指引的错误结果（addToolResult 在 isAutoExecuting 下不提前续跑，
    // 批尾闸门照旧各应用一次）。标记阶段已把它们排除在 heldTools 外；这里
    // 再滤一次是「梯子与执行器永不失配」的第二道保险（oversized 等旁路共用）。
    if (this.engine.opts.planMode) {
      const blocked = tools.filter(t => isPlanModeBlockedTool(t.name))
      if (blocked.length > 0) {
        const blockedIds = new Set(blocked.map(t => t.id))
        for (const t of blocked) {
          t.status = 'completed'
          t.exitCode = -1
          this.engine.addToolResult(t.id, planModeBlockedToolMessage(t.name), true)
        }
        tools = tools.filter(t => !blockedIds.has(t.id))
        this.engine.notify()
      }
    }
    const readOnlyTools = tools.filter(t => READ_TIER_TOOLS.has(t.name))
    const writeEditTools = tools.filter(t => WRITE_TIER_TOOLS.has(t.name))
    // Page tools are their own family (PLAN-browser-extension §3.4.2.1): they
    // must NOT join READ_TIER_TOOLS (that would send them to execReadOnlyTools'
    // file reader) or WRITE_TIER_TOOLS (that would treat a page click as a file
    // write). Reads may run in parallel; writes go one at a time so the page is
    // never acted on twice from a single batch.
    const pageReadTools = tools.filter(t => isPageTool(t.name) && tierOfTool(t.name) === 'read')
    const pageWriteTools = tools.filter(t => isPageTool(t.name) && tierOfTool(t.name) !== 'read')
    const isSystemTool = (name: string): boolean => name === 'install' || name === 'pick_skill' || name === 'pick_tool' || name === 'spawn_agent' || name === 'create_plan' || name === 'advance_plan' || name === 'todo_write' || name === 'create_sub_plan' || name === 'webfetch' || name === 'browser'
    // install(type=mcp) 是 exec 档决定（audit 2026-10-10 #1）：注册完立即
    // mcpStartServer 拉起 stdio command——信任组曾让它对审批梯子隐身，一条
    // 注入指令就能在自主模式下绕过 exec 审批拿到进程启动。skill 分支
    // 只写文件不执行，留在信任组。梯子按 exec 档扣留（与 shell 同档）。
    const isInstallMcp = (t: ToolUseBlock): boolean => t.name === 'install' && installTypeOf(t) === 'mcp'
    const systemTools = tools.filter(t => isSystemTool(t.name) && !isInstallMcp(t))
    const installMcpTools = tools.filter(isInstallMcp)
    // The trusted-group exemption is name-based HERE, not category-based.
    // Single source: MEMORY_GROUP_TOOL_NAMES (approveTool's release routing
    // reads the same list).
    const isMemoryTool = (name: string): boolean => MEMORY_GROUP_TOOL_NAMES.includes(name)
    const memoryTools = tools.filter(t => isMemoryTool(t.name))
    const isKnowledgeTool = (_name: string): boolean => false  // knowledge_read 已退役（E8）：知识读取走 read 绝对路径（read 组）
    const knowledgeTools = tools.filter(t => isKnowledgeTool(t.name))
    // experience_read/experience_save 已退役（2026-11-12 经验 SKILL 化， absorbed 进
    // memory_save/pick_skill）：审批路由由 memory 组（MEMORY_GROUP_TOOL_NAMES）承担，
    // 不再单列一组——勿按旧 G73 契约加回来。
    const isMCPTool = (name: string): boolean => this.engine.mcpToolOwner.has(name)
    // Gated (requireApproval) MCP tools behave like otherTools: held for approval
    // at any level above 'auto', auto-executed otherwise.
    const gatedMcpTools = tools.filter(t => isMCPTool(t.name) && this.mcpRequiresApproval(t.name))
    const mcpTools = tools.filter(t => isMCPTool(t.name) && !this.mcpRequiresApproval(t.name))
    const grouped = new Set([...readOnlyTools, ...writeEditTools, ...pageReadTools, ...pageWriteTools])
    const procReadTools = tools.filter(t => t.name === 'exec_logs' || t.name === 'exec_list')
    // 阶段完成协议（2026-11-11）：finish_stage 是纯协议调用（只写引擎上的结算
    // 记录，没有文件/进程副作用），永远不上审批梯子——它一旦被扣留，无人值守
    // 的阶段会停在 awaiting_approval 直到超时，最需要完成信号的时候偏偏没有。
    // 与 exec_logs 同款：独立分组 + execOtherTool 派发，不进 otherTools。
    const stageFinishTools = tools.filter(t => t.name === STAGE_FINISH_TOOL)
    const otherTools = tools.filter(t => !grouped.has(t) && !systemTools.includes(t) && !memoryTools.includes(t) && !knowledgeTools.includes(t) && !isMCPTool(t.name) && !installMcpTools.includes(t) && t.name !== 'ask_user' && t.name !== 'exec_logs' && t.name !== 'exec_list' && t.name !== STAGE_FINISH_TOOL)
    const spawnTools = systemTools.filter(t => t.name === 'spawn_agent')
    const held = this.heldTiers()
    // exec_logs is a read (P0-3 #14) dispatched through execOtherTool — never a
    // ladder call. Other allowlisted exec commands (P0-2 #5) run despite the
    // held tier: the user explicitly narrowed the ladder for their prefixes.
    const allowlist = await this.execAllowlist()
    const autoOther = otherTools.filter(t => !held.has('exec') || this.commandAllowlisted(t, allowlist))
    try {
      // spawn_agent hosts an independent engine per call, so a batch of them
      // runs CONCURRENTLY — that is multi-expert parallel delegation. They are
      // the long pole of any batch, so they start here and the serial groups
      // below run while the experts work; the batch still ends when the
      // slowest expert does. Interleaved completion is safe: addToolResult is
      // synchronous and already exercised concurrently by execReadOnlyTools.
      // Each executor swallows its own errors — this catch only keeps one
      // totally unexpected rejection from tearing down the other experts.
      const spawnBatch = spawnTools.length > 0
        ? Promise.all(spawnTools.map(t =>
            this.engine.toolExecutor.execSpawnAgent(t).catch((err: unknown) => {
              console.error('[AgentEngine] spawn_agent dispatch error:', err)
              t.status = 'completed'; t.exitCode = -1
              this.engine.addToolResult(t.id, `Error: ${err instanceof Error ? err.message : 'spawn_agent failed'}`, true)
            })
          ))
        : null
      // 流式预执行复用点（2026-12-31；2027-01-01 加速三刀 B 扩到 serial 组）：
      // 有 capture 条目的调用已由流中钩子提前跑（或正在跑）——这里 await 其
      // executor promise，把捕获的 hold 按 addToolResult 正常路径重放（此刻块
      // 已在转录、pending 已置，预算/自动标记/批尾闸门恰好各应用一次）；settle
      // 返回已重放的 id 集合，fresh 名单据此滤出（settle 内部已摘条目，事后读
      // map 判不了）。
      const settledReads = await this.settlePreExecuted(readOnlyTools)
      if (readOnlyTools.length > 0) await this.engine.toolExecutor.execReadOnlyTools(readOnlyTools.filter(t => !settledReads.has(t.id)))
      const settledPages = await this.settlePreExecuted(pageReadTools)
      if (pageReadTools.length > 0) await this.engine.toolExecutor.execPageReadTools(pageReadTools.filter(t => !settledPages.has(t.id)))
      // Same partition the marking stage used: protected-path writes never
      // auto-run (they wait on the ladder), and a spawned sub-agent's are
      // settled as flat rejections — its ladder can never release them.
      // (Dedicated wording: subAgentDeniedTool's text is about the plan
      // boundary, not the instructions file.)
      const writes = this.partitionWrites(writeEditTools)
      if (writes.denied.length > 0) {
        for (const t of writes.denied) {
          t.exitCode = -1
          t.status = 'completed'
          this.engine.addToolResult(t.id, '子代理无权修改项目指令文件（AGENTS.md / .pulsemind/AGENTS.md）——它是用户所有的工作区约定，修订须由用户提出。请完成你自己的节点工作；如认为约定需要修订，在你的报告里向父代理建议。', true)
        }
        this.engine.notify()
      }
      if (writes.auto.length > 0) for (const t of writes.auto) await this.engine.toolExecutor.execWorkspaceTool(t)
      // A page write clears the ladder only when its own tier allows it
      // (page_execute_js is 'exec' and stays held at 'always-ask').
      for (const t of pageWriteTools) {
        if (!requiresApproval(this.engine.opts.approvalMode ?? 'auto', tierOfTool(t.name))) {
          await this.engine.toolExecutor.execPageTool(t)
        }
      }
      // Independent non-gated MCP calls and webfetch calls run concurrently in a
      // batch (same safety invariant as execReadOnlyTools / spawnBatch: each
      // executor catches its own errors and settles addToolResult synchronously).
      if (mcpTools.length > 0) {
        await Promise.all(mcpTools.map((t) => this.engine.toolExecutor.execMCPTool(t)))
      }
      if (!held.has('exec') && gatedMcpTools.length > 0) for (const t of gatedMcpTools) await this.engine.toolExecutor.execMCPTool(t)
      if (!held.has('exec')) for (const t of installMcpTools) await this.engine.toolExecutor.execInstall(t)
      const webfetchTools = systemTools.filter((t) => t.name === 'webfetch')
      const settledFetches = await this.settlePreExecuted(webfetchTools)
      const webfetchBatch = webfetchTools.filter(t => !settledFetches.has(t.id)).length > 0
        ? Promise.all(webfetchTools.filter(t => !settledFetches.has(t.id)).map((t) => this.engine.toolExecutor.execWebFetch(t)))
        : null
      for (const t of systemTools) {
        if (t.name === 'spawn_agent' || t.name === 'webfetch') continue // started concurrently above
        if (t.name === 'pick_skill') await this.engine.toolExecutor.execPickSkill(t)
        else if (t.name === 'pick_tool') await this.engine.toolExecutor.execPickTool(t, (names) => {
          // Classify by built-in definition set (not mcpToolOwner): an MCP tool from a
          // server that connected after this loop's discovery is still a valid MCP pick.
          // PLAN-lazy-tool-call: these two registers are the listing's `*` ("already
          // loaded in this conversation") — nothing reads them as a gate any more.
          const builtinNames = new Set(this.engine.opts.toolManager.getEnabledTools().map(x => x.definition.name))
          this.engine.selectedMcpTools = names.filter(n => !builtinNames.has(n))
          this.engine.selectedBuiltinTools = names.filter(n => builtinNames.has(n))
        }, () => [...this.engine.selectedBuiltinTools, ...this.engine.selectedMcpTools])
        else if (t.name === 'install') await this.engine.toolExecutor.execInstall(t)
        else if (t.name === 'browser') await this.engine.toolExecutor.execBrowser(t)
        else if (t.name === 'create_plan') {
          await this.engine.planManager.execCreatePlan(t)
        }
        else if (t.name === 'advance_plan') {
          await this.engine.planManager.execAdvancePlan(t)
        }
        else if (t.name === 'todo_write') {
          // 2026-10-26 (user: 允许子代理用todo_write): no spawnedToolset guard —
          // a sub-agent keeps its OWN direct list in its own PlanManager (the
          // parent's plan is never visible to it). create_plan / advance_plan
          // keep their guards below: the graph boundary still holds.
          await this.engine.planManager.execTodoWrite(t)
        }
        else if (t.name === 'create_sub_plan') await this.engine.toolExecutor.execCreateSubPlan(t)
      }
      if (webfetchBatch) await webfetchBatch
      // serial 读组的预执行消费（加速三刀 B）：webfetch/procRead/memory 三处
      // 同一模式——settle 已重放的 id，fresh 名单照旧走原 executor。
      const settledMemory = await this.settlePreExecuted(memoryTools)
      if (memoryTools.length > 0) for (const t of memoryTools.filter(t => !settledMemory.has(t.id))) await this.engine.toolExecutor.execOtherTool(t)
      if (knowledgeTools.length > 0) for (const t of knowledgeTools) await this.engine.toolExecutor.execOtherTool(t)
      const settledProcRead = await this.settlePreExecuted(procReadTools)
      if (procReadTools.length > 0) for (const t of procReadTools.filter(t => !settledProcRead.has(t.id))) await this.engine.toolExecutor.execOtherTool(t)
      if (stageFinishTools.length > 0) for (const t of stageFinishTools) await this.engine.toolExecutor.execOtherTool(t)
      if (autoOther.length > 0) { for (const t of autoOther) await this.engine.toolExecutor.execOtherTool(t) }
      if (spawnBatch) await spawnBatch
      // One completed tool batch (results landed, loop about to re-request) —
      // the refill breaker's rounds-since-drop paces off this (P1).
      this.engine.recordToolBatchComplete()
    } catch (err) {
      this.engine.isAutoExecuting = false
      const msg = err instanceof Error ? err.message : 'Tool execution failed'
      console.error('[AgentEngine] Tool execution error:', msg)
      this.engine.agentStatus = { status: 'error', error: msg }
      this.engine.notify()
      return
    }
  }

  /** @internal */
  async handleToolUseResponse(toolUses: ToolUseBlock[]): Promise<void> {
    const opts = this.engine.opts

    const hasTruncated = toolUses.some(t => (t as { _jsonTruncated?: boolean })._jsonTruncated === true)
    if (hasTruncated) {
      this.engine.messages = addTruncatedResults(this.engine.messages, toolUses)
      this.engine.notify()
      // Synthetic error results landed — one batch by the same pacing contract.
      this.engine.recordToolBatchComplete()
      this.engine.continueLoopDetached('toolUse.truncated')
      return
    }

    // ── PLAN-lazy-tool-call: `call` blocks become their inner tool here, before
    // any consumer reads a name — grouping, the ladder, steering, persistence
    // and the cards all keep working on inner names. An accepted block
    // REPLACES the stream's block object in the message (mirror identity
    // contract — the same lesson as the _allowKey stamp below); a rejected one
    // stays as `call` and settles with one synthetic error result carrying the
    // schema it got wrong. The array is compacted in place: callers may hold
    // this very array (engine.toolUseBlocks).
    const callOutcomes = unwrapLazyCalls(toolUses, this.engine.lazyCandidates)
    if (callOutcomes.some(o => o.inner || o.error)) {
      const rejections: ContentBlock[] = []
      let write = 0
      for (let i = 0; i < callOutcomes.length; i++) {
        const outcome = callOutcomes[i]!
        const original = toolUses[i]!
        if (outcome.inner) {
          toolUses[write++] = outcome.inner
          swapToolUseBlock(this.engine.messages, original, outcome.inner)
        } else if (outcome.error) {
          original.status = 'completed'
          original.exitCode = 1
          rejections.push({ type: 'tool_result' as const, tool_use_id: original.id, content: outcome.error, is_error: true, tool_result_id: crypto.randomUUID() })
        } else {
          toolUses[write++] = original
        }
      }
      toolUses.length = write
      if (rejections.length > 0) {
        this.engine.messages = [...this.engine.messages, { id: generateMsgId(), role: 'user' as const, contentBlocks: rejections, createdAt: new Date().toISOString() }]
      }
      if (toolUses.length === 0) {
        // 纯合成批：全部被拒，结果已着陆、循环即将重请求 —— 与截断批同一计数
        // 口径；混批由下方 dispatchToolExecution 收尾的那一次打点覆盖。
        this.engine.notify()
        this.engine.recordToolBatchComplete()
        if (!this.engine.planScheduler.kick()) this.engine.continueLoopDetached('toolUse.rejected-batch')
        return
      }
    }

    // Reject tools with oversized parameters before dispatching
    const oversized = validateToolParams(toolUses)
    if (oversized.length > 0) {
      const oversizedIds = new Set(oversized.map(t => t.id))
      const oversizedResults: ContentBlock[] = oversized.map(t => {
        t.status = 'completed'
        const limits = TOOL_PARAM_LIMITS[t.name] || {}
        const details = Object.entries(limits)
          .filter(([key]) => typeof t.input?.[key] === 'string')
          .map(([key, max]) => `${key}: ${String(t.input?.[key] ?? '').length} chars (max ${max})`)
          .join(', ')
        const msg = `Tool "${t.name}" was rejected: parameter(s) too large (${details}). Please split the work into smaller calls.`
        return { type: 'tool_result' as const, tool_use_id: t.id, content: msg, is_error: true, tool_result_id: crypto.randomUUID() }
      })
      this.engine.messages = [...this.engine.messages, { id: generateMsgId(), role: 'user' as const, contentBlocks: oversizedResults, createdAt: new Date().toISOString() }]
      // Execute non-oversized tools
      const validTools = toolUses.filter(t => !oversizedIds.has(t.id))
      if (validTools.length > 0) {
        // Bookkeeping must match the normal path below (review_20261028 中2):
        // without the pending set + auto flag, every mid-dispatch result saw
        // an empty set and a clear flag and re-fired continueLoop from
        // addToolResult's straggler drain while its batch-mates were still
        // executing — concurrent streams on the shared request state, the
        // exact hazard the ask-family comment below names. The oversized
        // blocks themselves are already settled (synthetic results above) and
        // stay out of both registers.
        this.engine.toolUseBlocks = validTools
        this.engine.pendingToolIds = new Set(validTools.map(t => t.id))
        this.engine.isAutoExecuting = true
        try {
          await this.dispatchToolExecution(validTools)
        } finally {
          this.engine.isAutoExecuting = false
        }
      } else {
        // 纯合成批：全部被拒，结果已着陆、循环即将重请求 —— 与下方截断批同一
        // 计数口径；混批由 dispatchToolExecution 收尾的那一次打点覆盖，不重复。
        this.engine.recordToolBatchComplete()
      }
      this.engine.notify()
      // Same drain gate as the normal tail below: a held call (the ladder
      // re-applied inside dispatchToolExecution kept it out of the executors)
      // or a background-exec straggler still owns the pending set — starting
      // the next LLM round over it would run concurrent with its result.
      // Held calls park the turn exactly the way addToolResult's tail paints
      // awaiting_approval (AgentEngine's stillHeld filter reads the same
      // toolUseBlocks register set above).
      if (this.engine.pendingToolIds.size > 0) {
        const stillHeld = this.engine.toolUseBlocks.filter(t => this.engine.pendingToolIds.has(t.id) && t.status === 'pending')
        if (stillHeld.length > 0) {
          this.engine.agentStatus = { status: 'awaiting_approval', tools: stillHeld }
          this.engine.notify()
        }
      } else if (!this.engine.planScheduler.kick()) {
        this.engine.continueLoopDetached('toolUse.oversized')
      }
      return
    }

    // 计划模式门禁（标记阶段，2026-12-31）：被拦截的调用不进入任何分类 /
    // 审批梯子（写/exec 工具在 always-ask 下会被扣留并 park awaiting_approval；
    // 计划模式里它们必须立即结算为 blocked 错误，不等人批）。toolUseBlocks 与
    // pendingToolIds 仍登记全量（派发阶段结算 blocked 后自然清空驱动续跑）。
    const planBlockedIds = this.planBlockedIds(toolUses)
    const capabilityRejectedIds = new Set(toolUses.filter(t => capabilityRejection(t.name, this.engine.opts) != null).map(t => t.id))
    const runnableToolUses = toolUses.filter(t => !planBlockedIds.has(t.id) && !capabilityRejectedIds.has(t.id))

    const readOnlyTools = runnableToolUses.filter(t => READ_TIER_TOOLS.has(t.name))
    const writeEditTools = runnableToolUses.filter(t => WRITE_TIER_TOOLS.has(t.name))
    const askUserTools = runnableToolUses.filter(t => t.name === 'ask_user')
    // Page tools: reads never wait, writes wait per their own tier
    // (`page_execute_js` = 'exec', the rest = 'write').
    const pageTools = runnableToolUses.filter(t => isPageTool(t.name))
    const pageWriteTools = pageTools.filter(t => tierOfTool(t.name) !== 'read')
    const isSystemTool = (name: string): boolean => name === 'install' || name === 'pick_skill' || name === 'pick_tool' || name === 'spawn_agent' || name === 'create_plan' || name === 'advance_plan' || name === 'todo_write' || name === 'create_sub_plan' || name === 'webfetch' || name === 'browser'
    // install(type=mcp) 挂 exec 档（audit 2026-10-10 #1，同 dispatch 侧注释）：
    // 注册完立即拉起 stdio 进程，信任组曾让它在自主模式下绕过 exec 审批。
    const isInstallMcp = (t: ToolUseBlock): boolean => t.name === 'install' && installTypeOf(t) === 'mcp'
    const installMcpTools = runnableToolUses.filter(isInstallMcp)
    const systemTools = runnableToolUses.filter(t => isSystemTool(t.name) && !isInstallMcp(t))
    const isMemoryTool = (name: string): boolean => MEMORY_GROUP_TOOL_NAMES.includes(name)
    const memoryTools = runnableToolUses.filter(t => isMemoryTool(t.name))
    const isKnowledgeTool = (_name: string): boolean => false  // knowledge_read 已退役（E8）：知识读取走 read 绝对路径（read 组）
    const knowledgeTools = runnableToolUses.filter(t => isKnowledgeTool(t.name))
    // experience_read/experience_save 已退役（2026-11-12 经验 SKILL 化）：见上方
    // dispatch 侧同款注释——审批路由由 memory 组承担，不再单列。
    const isMCPTool = (name: string): boolean => this.engine.mcpToolOwner.has(name)
    const mcpApprovalTools = runnableToolUses.filter(t => isMCPTool(t.name) && this.mcpRequiresApproval(t.name))
    const mcpTools = runnableToolUses.filter(t => isMCPTool(t.name))
    const pageHeldTools = pageWriteTools.filter(t => requiresApproval(this.engine.opts.approvalMode ?? 'auto', tierOfTool(t.name)))
    // finish_stage 不进 otherTools：它是阶段完成协议，派发侧独立成组（永不
    // 上梯子），这里若漏掉排除，always-ask 下它会被当成普通工具扣留。
    const otherTools = runnableToolUses.filter(t => !readOnlyTools.includes(t) && !writeEditTools.includes(t) && !pageTools.includes(t) && !systemTools.includes(t) && !memoryTools.includes(t) && !knowledgeTools.includes(t) && !mcpTools.includes(t) && !installMcpTools.includes(t) && t.name !== 'ask_user' && t.name !== 'exec_logs' && t.name !== 'exec_list' && t.name !== STAGE_FINISH_TOOL)

    // The approval ladder decides what waits: at 'always-ask' shell / ungrouped
    // / gated MCP calls and file writes all wait; 'auto' (自主模式) and
    // 'no-sandbox' hold nothing. Page writes go by their own tier (reads are
    // dispatched, never held).
    // A session-allowlisted exec command (P0-2 #5) is NOT held at any level —
    // the user already named its prefix with 本会话总是允许.
    const held = this.heldTiers()
    const allowlist = await this.execAllowlist()
    const otherHeld = otherTools.filter(t => !this.commandAllowlisted(t, allowlist))
    if (held.has('exec')) {
      // Stamp the stable prefix the third approval button (本会话总是允许) will
      // store — computed here, off the same input the partition just matched,
      // so the button and the ladder can never disagree about the key.
      //
      // The stamp REPLACES the block object (the mirror identity contract — the
      // same lesson as patchToolUse): the stream runner already appended these
      // blocks to a message and notified, and the content signature caches by
      // object identity, so an in-place write would never re-sign the message —
      // no messages_update, and the third button would only ever appear through
      // a snapshot re-hydration (切走会话再切回来). A fresh object re-signs,
      // and this turn's next notify ships it to every mirror client.
      for (let i = 0; i < otherHeld.length; i++) {
        const t = otherHeld[i]
        // script（PLAN-code-mode）的键是常量 'script-mode'——与 commandAllowlisted
        // 的判定同源，第三键与梯子永远不会对不上。
        const key = t.name === 'script' ? 'script-mode' : commandAllowlistKey(buildCommandFromSkillInput(t.name, t.input || {}, this.engine.opts.platformInfo?.platform || '', this.engine.opts.platformInfo?.ripgrepPath))
        if (!key) continue
        const stamped = { ...t, _allowKey: key } as ToolUseBlock
        otherHeld[i] = stamped
        const ti = toolUses.indexOf(t)
        if (ti !== -1) toolUses[ti] = stamped
        swapToolUseBlock(this.engine.messages, t, stamped)
      }
    }
    const writes = this.partitionWrites(writeEditTools)
    const heldTools = [
      ...writes.held,
      ...(held.has('exec') ? [...otherHeld, ...mcpApprovalTools, ...installMcpTools] : []),
      ...pageHeldTools,
    ]

    this.engine.toolUseBlocks = toolUses
    this.engine.pendingToolIds = new Set(toolUses.map(t => t.id))
    this.engine.isAutoExecuting = true
    // The partition is held vs. not-held, never an enumeration of the auto-run
    // groups: enumerating them skipped `otherTools` (shell exec) and gated MCP,
    // so at 'auto' those executed while still wearing the stream's 'pending' —
    // and the next tool's addToolResult parked the engine on awaiting_approval,
    // painting the approval ladder for a call the ladder never held until the
    // executor's own status write wiped it a beat later (「即使权限设为完全访问，
    // 权限审批框也会先出现，再自动消失」). ask_user is not held either and runs
    // through the same marking.
    const heldIds = new Set(heldTools.map(t => t.id))
    // A non-held call is ACCEPTED here, but the serial groups below start
    // tools one at a time — so it rides 'queued' (hourglass in the tool
    // header) until its own executor's entry mark flips it to 'running'
    // (loading). The blanket-'running' marking this replaced made every
    // batch-mate wear the executing glyph while actually waiting its turn.
    for (const t of toolUses) if (!heldIds.has(t.id) && !this.engine.preExecCaptures.has(t.id)) t.status = 'queued'
    // What the ladder holds stays pending until the user approves it.
    for (const t of heldTools) t.status = 'pending'
    this.engine.notify()

    await this.dispatchToolExecution(toolUses)

    this.engine.isAutoExecuting = false
    // Report progress for spawned agents after each tool execution batch.
    // 进度上报是装饰性的（conv_20261227 sub_…l8ad7zi 复盘）：它跨进父引擎的
    // notify 链——在那里抛异常会死在批尾 continueLoop 之前，引擎就地冻结成
    // 无标志僵尸（watchdog 10 分钟后才结算）。进度永远不值得这个代价。
    if (this.engine.onSpawnProgress && (this.engine.isSpawnedSubAgent || this.engine.opts.sessionRole === 'subagent')) {
      const completed = toolUses.filter(t => t.status === 'completed').length
      try {
        this.engine.onSpawnProgress(`子代理进度: [${completed}/${toolUses.length}] ${toolUses.map(t => t.name).join(', ')}`)
      } catch (err) {
        console.warn('[AgentEngine] spawn progress reporting failed (ignored):', err instanceof Error ? err.message : err)
      }
    }

    // ── Sub-agent ask_user fail-fast ──────────────────────────────────
    // (isSpawnedSubAgent, NOT spawnSystemPrompt — the assistants' pinned
    // override lands in the same field and their transcript has a live user to
    // answer): a spawned agent has no user channel, so ask_user must fail fast
    // instead of parking forever. isAutoExecuting suppresses addToolResult's
    // per-result continuation while the whole ask family settles — each result
    // would otherwise re-fire continueLoop over the same emptied pending set
    // and run concurrent streams on the shared request state — so the ONE
    // explicit continuation below is the only one.
    if (askUserTools.length > 0 && this.engine.isSpawnedSubAgent) {
      this.engine.isAutoExecuting = true
      for (const t of askUserTools) {
        this.engine.addToolResult(t.id, 'ask_user is not available in sub-agent mode.', true)
        t.status = 'completed'
      }
      this.engine.isAutoExecuting = false
      if (this.engine.pendingToolIds.size === 0) this.engine.continueLoopDetached('toolUse.ask-drained')
      else { this.engine.agentStatus = { status: 'completed' }; this.engine.notify(); this.engine.resolveCompletionIfSpawned('completed') }
      this.engine.notify()
      safeInvokeObserver(opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason: 'tool_use', status: this.engine.agentStatus }, 'afterLlmCall')
      return
    }

    // ── Nothing held: the batch either ran to completion or is still
    // draining asynchronously (a running command's exit closes the loop). ──
    if (heldTools.length === 0) {
      if (askUserTools.length > 0) {
        this.engine.agentStatus = { status: 'awaiting_user_input', tools: askUserTools }
      } else if (this.engine.pendingToolIds.size === 0) {
        // 阶段完成协议（2026-11-11）：本批里有合法的 finish_stage 时，回合到这里
        // 就结束——不再起一轮 LLM（模型已声明结果状态，结算交给 pipeline-engine）。
        // 放在 kick() 之前：finish 是阶段级终止信号，调度器没有接下来要派的东西。
        // 同批的写工具并不被跳过——本分支只在整批跑完且 pending 清空后才到。
        if (this.engine.consumeStageFinishTurnEnd()) {
          // 阶段完成协议是真终局（2026-11-19 结算即盖章）：模型已声明结果状态、
          // 不再起一轮 LLM，回合在这里关死——运行段累计照盖。同分支族里 934 行
          // 的 completed 刻意不盖：那是「长跑命令退出后 addToolResult 重开循环」
          // 的排水形态，盖了表回合就再也拿不回时长。
          stampTurnDuration(this.engine.messages, this.engine.turnClock)
          this.engine.agentStatus = { status: 'completed' }
          this.engine.resolveCompletionIfSpawned('completed')
        } else if (!this.engine.planScheduler.kick()) {
          // kick() true = the scheduler just dispatched a wave (or an attempt
          // owns the turn): status is `executing` and the batch's own drain
          // re-enters here — painting `completed` over it would report the turn
          // finished while experts are still running.
          this.engine.continueLoopDetached('toolUse.batch-tail')
        }
      } else if (this.engine.planScheduler.kick({ midDrain: true })) {
        // Chained attempts (2026-09-30) are still registered in the pending
        // set: the scheduler owns the turn — its kick settles, chains more or
        // waits, and the chained spawns' own addToolResult tail closes the
        // loop. Falling through to `completed` here used to end the turn
        // under live experts. midDrain additionally forbids the clean
        // 'dispatch' — re-entering handleToolUseResponse from here would
        // clobber the in-flight chained ids out of pendingToolIds
        // (review_20260930 中5).
      } else { this.engine.agentStatus = { status: 'completed' }; this.engine.resolveCompletionIfSpawned('completed') }
      this.engine.notify()
      safeInvokeObserver(opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason: 'tool_use', status: this.engine.agentStatus }, 'afterLlmCall')
      return
    }

    // ── Held calls on the ladder: the approval UI owns the loop from here.
    // Only an explicit approval (or rejection) settles each held tool, so the
    // pending set is exactly them — plus the ask cards of a MIXED batch. ──
    if (askUserTools.length > 0) {
      // Mixed batch (ask_user + ladder-held calls — a weak model's shape): the
      // question leads. Both parks share the pending set: answering the
      // question drops the engine onto awaiting_approval via addToolResult's
      // repaint (remaining-held branch there), and the hosted flow registers
      // the ask entries here, the approval prompts after the repaint. The
      // pre-fix shape dropped the ask ids from the pending set entirely — the
      // question was never asked, reconcile faked a "cancelled" result, and
      // the hosted panel's answer bounced with unknown callId.
      this.engine.pendingToolIds = new Set([...heldTools, ...askUserTools].map(t => t.id))
      this.engine.agentStatus = { status: 'awaiting_user_input', tools: askUserTools }
      safeInvokeObserver(opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason: 'tool_use', status: { status: 'awaiting_user_input', tools: askUserTools } }, 'afterLlmCall')
    } else {
      // tools carries ONLY the held calls: session-manager ships status.tools
      // to hosted clients verbatim, and the whole batch here would mint
      // approval cards (with 120s auto-reject timers) for tools that already
      // ran — a completed card flipped to 已拒绝 when the timer fired.
      this.engine.pendingToolIds = new Set(heldTools.map(t => t.id))
      this.engine.agentStatus = { status: 'awaiting_approval', tools: heldTools }
      safeInvokeObserver(opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason: 'tool_use', status: { status: 'awaiting_approval', tools: heldTools } }, 'afterLlmCall')
    }
    this.engine.notify()
  }

  /** @internal */
  async handleMaxTokensResponse(toolUses: ToolUseBlock[]): Promise<void> {
    // A max_tokens cut with NO tool calls is a finished-in-spite-of-truncation
    // text answer: the turn must close here. Continuing would re-issue a
    // request with nothing new on the wire — and a reasoning model that burns
    // its hidden thinking budget (finish_reason=length on a short visible
    // reply) then re-issues itself content-less rounds forever, improvising
    // 「你发了空消息」 at each wake-up (user report 2026-09-20, ws_1789878852687).
    // Only truncated tool_use params need the loop: their synthetic error
    // results must reach the model so it can retry the calls.
    if (toolUses.length === 0) {
      this.engine.handleEndTurnResponse('max_tokens')
      return
    }
    this.engine.messages = addTruncatedResults(this.engine.messages, toolUses); this.engine.notify()
    // 合成错误批着陆、循环即将重请求 —— 与 handleToolUseResponse 截断分支的
    // 打点同款批同款计数（review_20260930 中2：此前同形状一个计一个不计）。
    this.engine.recordToolBatchComplete()
    safeInvokeObserver(this.engine.opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason: 'max_tokens', status: { status: 'streaming' } }, 'afterLlmCall')
    this.engine.continueLoopDetached('maxTokens.continue')
  }

  /** @internal */
  handleEndTurnResponse(stopReason: string | null): void {
    // Plan scheduler (PLAN-plan-scheduler): a turn that stops with the plan
    // still open is not a stopping point — a delivered wave settles and the
    // READY set dispatches here, keeping the turn OPEN (true = do NOT close,
    // no `completed` status, the clock keeps running, exactly like the nudge
    // above). consult/none fall through: a failure the model has not answered,
    // or the completed plan's final synthesis, is an ordinary turn end.
    if (this.engine.planScheduler.kick()) return
    // Todo closure gate (2026-11-12, user: 任务已完成但 todo list 未更新): a
    // turn that did tool work and stops while the direct plan's checklist
    // still has pending entries is re-issued ONCE with the closure directive —
    // settle or block the entries, then close. Blocked entries don't fire the
    // gate (a legitimate close), and the quota bound lives in the engine like
    // the nudge above: the second open-ended close closes normally.
    if (this.engine.nudgeTodoIfUnsettled(stopReason)) return
    // 工具执行期缓冲的转向（PLAN-mid-stream-steer M2，2026-12-13）：模型选择
    // 收尾时还有未派发的转向 → 回合不关，追加成 user 消息后立刻再进一轮
    // （同暂存队列的「下一回合」语义）。循环帽已满时 continueLoop 自己停在
    // awaiting_extension，缓冲原样留给 extendLoop/resume——这里照样 return，
    // 不上 completed，时钟不收。
    if (this.engine.drainPendingSteers()) {
      this.engine.continueLoopDetached('steer-drain')
      return
    }
    // 正常收口也盖 NOW-marker（2026-11-18）：走到这里回合必关——三个续发门
    // （召唤 nudge / 调度器 kick / todo 收口门）任何一个续发都提前 return 了。
    // 模型无视收口指令、或 max_tokens 截断收尾时，currentNodeId 可能还指着
    // 最后一轮的节点——回合已关，marker 不许存活（同 stopExecution，见
    // PlanManager.clearCurrentMarker）。
    this.engine.planManager.clearCurrentMarker()
    // The turn's duration — user send → this last output character, with every
    // thinking round and tool call in between counted and any stretch parked on
    // the user (held approval / ask_user / loop-limit prompt / manual pause)
    // excluded. The clock is the accumulator that knows the difference; the
    // per-round times stay on the intermediate messages.
    // 终态词（2026-11-12）：同一次回溯顺手盖上。此前 max_tokens 截断与
    // 「模型自己停的」在数据面完全同形——两处都写 completed，遥测层看不到
    // 早停健康度，事后也无从统计截断率。
    const stop = classifyStopReason(stopReason)
    // The turn's duration — user send → this last output character, with every
    // thinking round and tool call in between counted and any stretch parked on
    // the user (held approval / ask_user / loop-limit prompt / manual pause)
    // excluded. The clock is the accumulator that knows the difference; the
    // per-round times stay on the intermediate messages.
    // 结算即盖章（2026-11-19）：本函数不再是唯一盖章点——错误终态/停止/打断/
    // finish_stage 都走同一 stampTurnDuration（倒序搜索的细节见 turn-clock.ts）。
    stampTurnDuration(this.engine.messages, this.engine.turnClock, stop)
    // 唯一需要能在日志里数出来的形态：它不是「模型选择收尾」，是输出预算耗尽。
    if (stop === 'max_tokens') {
      console.warn(`[AgentEngine] turn closed by max_tokens — output truncated (msgs=${this.engine.messages.length}, toolRounds=${this.engine.toolRoundsThisTurn})`)
    }
    // ── 提问不停车三态收尾（2027-01-01）── 位于四个续发门之后：门保持回合开
    // 的路径（召唤 nudge / 调度器 kick / todo 收口 / steer-drain）优先照旧；
    // 走到这里并行回合必关，但 parkedAskIds 挂着时「关」分两形态：
    //   · 仍有未答（块无真实 tool_result）→ 重停：ask id 回归 pendingToolIds
    //     （后续应答走现行 awaiting flip + tail 主路），状态回 awaiting_user_input，
    //     提示条/输入锁/尾部否决随状态一起回来；
    //   · 全部已答（窗口中经卡片应答，占位符已原位替换）→ 续跑：答案驱动下一轮，
    //     模型读到真实回答继续原任务（与纯挂起应答的 tail 同语义，只是轮次由
    //     收尾派发——窗口中的 tail 早退过，见 addToolResult）。
    //   · 无并行窗口 → 落到下方照旧 completed。
    // 两条新路径都不调 schedulePostTurnCompaction：回合语义仍在继续（续跑/
    // 重停后的下一轮终点自会走正常的 completed 收口）。
    if (this.engine.parkedAskIds.size > 0) {
      const stillOpen: ToolUseBlock[] = []
      for (const id of this.engine.parkedAskIds) {
        if (this.engine.parkedAskAnsweredIds.has(id)) continue
        if (hasRealToolResult(this.engine.messages, id)) continue
        const block = findToolUseBlockIn(this.engine.messages, id)
        if (block) stillOpen.push(block)
      }
      if (stillOpen.length > 0) {
        this.engine.pendingToolIds = new Set(stillOpen.map(t => t.id))
        this.engine.parkedAskIds = new Set()
        this.engine.parkedAskAnsweredIds = new Set()
        stampTurnDuration(this.engine.messages, this.engine.turnClock, stop)
        this.engine.agentStatus = { status: 'awaiting_user_input', tools: stillOpen }
        try {
          this.engine.notify()
          safeInvokeObserver(this.engine.opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason, status: this.engine.agentStatus }, 'afterLlmCall')
          safeInvokeObserver(this.engine.opts.hooks?.afterSession, { messages: this.engine.messages, status: this.engine.agentStatus }, 'afterSession')
        } catch (err) {
          console.warn('[AgentEngine] turn-end notify/hook failed (repark continues):', err)
        }
        return
      }
      // 全部已答 → 续跑。并行回合的运行段照常盖章（时钟随后空闲——续跑轮不计
      // 时长，诚实边界），NOW-marker 已在上面清过。
      this.engine.parkedAskIds = new Set()
      this.engine.parkedAskAnsweredIds = new Set()
      stampTurnDuration(this.engine.messages, this.engine.turnClock, stop)
      this.engine.continueLoopDetached('parkedAsk.resume')
      return
    }
    this.engine.agentStatus = { status: 'completed', stopReason: stop }
    try {
      this.engine.notify()
      safeInvokeObserver(this.engine.opts.hooks?.afterLlmCall, { messages: this.engine.messages, stopReason, status: { status: 'completed', stopReason: stop } }, 'afterLlmCall')
      safeInvokeObserver(this.engine.opts.hooks?.afterSession, { messages: this.engine.messages, status: { status: 'completed', stopReason: stop } }, 'afterSession')
    } catch (err) {
      // 回合收尾面上的异常就地吞掉：onStreamComplete 对本函数是同步调用且无
      // await 方，一个逃逸的 rejection 就是静默死亡——终局消息已入库、状态已
      // 写 completed，唯独结算没跑，用户看到的就是「专家做完了、光标还在」。
      console.warn('[AgentEngine] turn-end notify/hook failed (settle continues):', err)
    } finally {
      // 结算是引擎对派发方的契约，不依赖 notify 的健康（conv_20260929224057：
      // 5 专家并行评审，4 个的终局消息带完整 stats 入库，但结算从未到达父代理
      // ——派发方的 `await waitForCompletion()` 永远挂起，回合停在 busy，光标
      // 常亮数小时）。notify 链路上任何一个 session 事件 sink 抛异常（webContents
      // 正在销毁、ws send 失败）都不能吞掉它；sink 侧另有逐个隔离（session-manager
      // 的 emit），这里是最后一道。
      this.engine.resolveCompletionIfSpawned('completed')
    }
    // Post-turn compaction prewarm (fire-and-forget): the turn is closed, the
    // engine idle — if usage is high, the expensive history-summary LLM call
    // runs NOW instead of blocking the next turn's first request. Compacting
    // at this clean boundary is the whole point: mid-request the drop lands
    // under a running task, at turn end the next round starts fresh.
    this.engine.schedulePostTurnCompaction()
  }

}
