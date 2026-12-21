// ── Script service (PLAN-code-mode M1) ──
// The host-side entry the script tool rides (mirror of BrowserService.runCode's
// role, much smaller — the script service owns no long-lived state: the kernel
// is stateless and the domains' state lives in the existing services). THIS is
// the module that imports the real (SQLite/playwright-dragging) services and
// wires them into the pure facade — facade.ts itself stays vitest-importable.

import { auditStore } from '../storage/audit-store'
import { currentSessionSandbox } from '../sandbox/session-context'
import { detectShellFileWrite } from '../../renderer/src/agent/command-builder'
import { isProjectInstructionsPath } from '../../renderer/src/agent/system-prompt-builder'
import type { BrowserCommand } from '../../shared/browser-client/protocol'
import {
  svcEditFile,
  svcFileStat,
  svcFindFiles,
  svcListDir,
  svcReadFile,
  svcSearchWorkspace,
  svcWriteFile,
} from '../services/file-ops'
import {
  svcExecKill,
  svcExecLogs,
  svcExecuteBackground,
  svcExecuteCommand,
  svcListBackground,
} from '../services/terminal'
import { invokeGitAction } from '../git/git.service'
import { browserService } from '../browser/BrowserService'
import { serverManager } from '../mcp/MCPServerManager'
import { runScriptCode, type ScriptRunOutput } from './kernel'
import { createScriptFacade } from './facade'

export interface ScriptRunPayload {
  code: string
  timeoutMs?: number
  scopeId?: string
  /** 子代理拒写臂（PLAN-code-mode）：true = facade 的 write/edit 拒绝指令文件。 */
  denyInstructionWrites?: boolean
}

/** One audit row per script invocation (the code preview is the target); the
 *  facade's own calls add their domain lines (fs.write / exec / browser.*) on
 *  the channels they already ride. */
export async function runScript(payload: ScriptRunPayload): Promise<ScriptRunOutput> {
  const scopeId = payload.scopeId || 'unscoped'
  // Script `shell` shares the agent's persistent shell/cwd continuity: the
  // session id is the shellKey the agent exec path passes (a script `cd` moves
  // the foreground; a later exec/background starts where it left off).
  const shellKey = scopeId === 'unscoped' ? undefined : scopeId
  auditStore.record({
    scope: 'project',
    actor: scopeId,
    action: 'script',
    target: payload.code.slice(0, 160),
    decision: 'allowed',
  })
  return runScriptCode(payload, {
    create: (ctx) =>
      createScriptFacade({
        scopeId,
        noteWrite: ctx.noteWrite,
        noteRead: ctx.noteRead,
        emitImage: ctx.emitImage,
        denyInstructionWrites: payload.denyInstructionWrites === true,
        services: {
          readFile: svcReadFile,
          writeFile: svcWriteFile,
          editFile: svcEditFile,
          listDir: svcListDir,
          fileStat: svcFileStat,
          searchWorkspace: svcSearchWorkspace,
          findFiles: svcFindFiles,
          executeCommand: async (command, cwd, timeoutMs) => {
            // svcExecuteCommand 是流式 API：promise 只回 processId，输出走
            // emit sink、完成走 sink.exit。脚本要的是同步拿全量输出——收集
            // sink + 等 exit（idle/wall 超时路径都会发 exit，不会挂死）。
            let out = ''
            let code: number | null = null
            let signal: string | null = null
            let errMsg: string | null = null
            const exited = new Promise<void>((resolve) => {
              const r = svcExecuteCommand(command, cwd, timeoutMs, {
                output: (_pid, _type, data) => { out += data },
                exit: (_pid, c, s) => { code = c; signal = s; resolve() },
                error: (_pid, message) => { errMsg = message },
              }, shellKey)
              void r.catch(() => resolve())
            })
            await exited
            const suffix = (code !== null && code !== 0 ? `\n[exit code ${code}${signal ? ` (${signal})` : ''}]` : '') + (errMsg ? `\n[error] ${errMsg}` : '')
            return out + suffix
          },
          executeBackground: (command, cwd, name, timeoutMs) => svcExecuteBackground(command, cwd, shellKey, name, timeoutMs),
          execLogs: async (pid, tailBytes) => svcExecLogs(pid, tailBytes),
          execKill: async (pid) => svcExecKill(pid),
          execList: async () => svcListBackground(scopeId),
          gitInvoke: invokeGitAction,
          browserExecute: async (cmd: BrowserCommand) => browserService.executeCommand(cmd, scopeId),
          // MCP（2026-12-02，A 整卡覆盖）：主进程已持有连接，脚本直连——不
          // 经渲染端的 mcp__server__tool 名字路由。config 不下发（里面可能有
          // 密钥/headers），脚本只需要选工具的那点信息。
          mcpListServers: () =>
            serverManager.listServers().map((srv) => ({
              id: srv.id,
              name: srv.name,
              status: srv.status,
              requireApproval: srv.config.requireApproval === true,
              tools: srv.tools.map((tool) => ({ name: tool.name, description: tool.description })),
            })),
          mcpCallTool: (serverId, toolName, args) => serverManager.callTool(serverId, toolName, args),
          workspaceDir: () => currentSessionSandbox()?.workspaceDir,
          isInstructionPath: isProjectInstructionsPath,
          shellWriteTrip: detectShellFileWrite,
        },
      }),
  })
}
