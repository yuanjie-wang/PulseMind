// ── Script service (PLAN-code-mode M1) ──
// The host-side entry the script tool rides (mirror of BrowserService.runCode's
// role, much smaller — the script service owns no long-lived state: the kernel
// is stateless and the domains' state lives in the existing services). THIS is
// the module that imports the real (SQLite/playwright-dragging) services and
// wires them into the pure facade — facade.ts itself stays vitest-importable.

import { auditStore } from '../storage/audit-store'
import { joinDataPath } from '../storage'
import { currentSessionSandbox } from '../sandbox/session-context'
import { detectShellFileWrite } from '../../renderer/src/agent/command-builder'
import { isProjectInstructionsPath } from '../../renderer/src/agent/system-prompt-builder'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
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
import { dropVanishedScriptWrites, runScriptCode, type ScriptRunOutput } from './kernel'
import { createScriptFacade, formatScriptShellOutput } from './facade'
import { performSimpleFetch } from '../ipc/api-proxy.handler'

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
  const out = await runScriptCode(payload, {
    // 返回值超限的 scratch 落盘（2026-12-27）：kernel 级全量 offload——renderer
    // 护栏的 tmp/trunc offload 只能救回被 kernel 256KB 砍过的文本，真尾部在这
    // 里才保得住。dumpLlmRequest 同款直写：不走 svcWriteFile（审计行/路径锁/
    // captureTaskBaseline 都不适合 scratch dump，尤其不许污染回合预览基线）。
    // 目录已由 ensureDataDir 创建、tmp-cleanup 按 7 天 TTL 清扫、对模型 read
    // 豁免（guard.ts truncRoot sanctioned root）。
    offload: async (content) => {
      try {
        const file = joinDataPath('tmp', 'trunc', `script_${Date.now()}_${randomUUID().slice(0, 8)}.txt`)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, content, 'utf-8')
        return file
      } catch {
        return null
      }
    },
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
            let cwdAfter: string | undefined
            const exited = new Promise<void>((resolve) => {
              const r = svcExecuteCommand(command, cwd, timeoutMs, {
                output: (_pid, _type, data) => { out += data },
                exit: (_pid, c, s, cwdEnd) => { code = c; signal = s; cwdAfter = cwdEnd; resolve() },
                error: (_pid, message) => { errMsg = message },
              }, shellKey)
              void r.catch(() => resolve())
            })
            await exited
            // cwd 尾行（2026-12-27）：`cd x; cmd` 用 `;` 连接时 cd 失败后 cmd 会
            // 在旧目录照跑报成功——每条结果回显执行后的目录，模型才看得到自己
            // 站在哪（持久 shell 的 cwd 带续语义不变）。
            return formatScriptShellOutput(out, { code, signal, errMsg, cwdAfter })
          },
          executeBackground: (command, cwd, name, timeoutMs) => svcExecuteBackground(command, cwd, shellKey, name, timeoutMs),
          execLogs: async (pid, tailBytes) => svcExecLogs(pid, tailBytes),
          execKill: async (pid) => svcExecKill(pid),
          execList: async () => svcListBackground(scopeId),
          gitInvoke: invokeGitAction,
          // HTTP（2026-12-31）：与独立 webfetch 同一条 performSimpleFetch 通道
          // ——SSRF 校验（validateRequestUrl）、50MB 帽、30s 默认超时全在那一
          // 份实现里，这里只原样转发（timeoutMs 是脚本侧唯一可调项）。
          fetchText: (url, opts) => performSimpleFetch(url, { method: opts?.method, headers: opts?.headers, body: opts?.body, timeoutMs: opts?.timeoutMs }),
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
  // 写入清单只保留脚本结束时仍在盘上的文件（2027-01-02）：同一段脚本里
  // 写临时 spec → 跑测试 → `rm -f` 是常见形态，旧清单把这些已删路径也报成
  // Writes，改动卡与台账便把幽灵文件挂到用户面前（点开「文件不存在或已被
  // 移动」）。删除发生在脚本内、shell rm 不留痕——结算时按磁盘现状收口是
  // 唯一不会漏的判据（历史转写由回合改动卡的可见性过滤兜底）。
  const writes = await dropVanishedScriptWrites(out.writes, async (path) => (await svcFileStat(path)) !== null)
  return { ...out, writes }
}
