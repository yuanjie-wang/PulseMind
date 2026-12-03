// ── Script facade composition root (PLAN-code-mode M1) ──
// The `agent` object graph the script sandbox sees. Every method funnels into
// the SAME service seams the built-in tools use, so the path jail, deny-roots,
// the audit trail and the URL whitelist all hold no matter what the script
// says — the facade adds no new power, it only repackages existing tool
// surface as callable functions.
//
// v1 domains (PLAN-code-mode 裁定): workspace / shell / git / browsers / sleep
// / documentation. NOT in: ask_user, plan/todos, spawn_agent (turn-state and
// interaction tools have no meaning inside a script), engine meta tools,
// install, page_* (extension reverse RPC), ocr/webfetch/office (later).
//
// `mcp` (2026-12-02, user ruling 「A 整卡覆盖」): the script reaches connected
// MCP servers directly through the main-process serverManager — no renderer
// round-trip, no per-call MCP card. The script's single exec-tier approval card
// covers those calls; the card itself warns which connected servers carry
// `requireApproval` (ApprovalArea), and the session-wide 「本会话总是允许脚本」
// (script-mode) therefore bypasses `requireApproval` too — accepted trade-off.
//
// THIS MODULE IS PURE: every service arrives through the required `services`
// seam, so vitest drives the facade with mocks and the production wiring (real
// svc* / terminal / git / BrowserService, all of which drag SQLite or
// playwright and cannot load under plain node) lives in ./service.ts — the
// same seam discipline as persistent-shell-protocol (AGENTS 单测纪律).

import { guardCallable, guardMembers } from '../../shared/browser-client/member-guard'
import { createBrowserFacade } from '../../shared/browser-client/facade'
import type { FacadeImage } from '../../shared/browser-client/facade'
import type { BrowserCommand, BrowserCommandResult } from '../../shared/browser-client/protocol'
import type { GitAction } from '../../shared/types/git'
import { SCRIPT_MAX_SLEEP_MS } from './kernel'
import type { ScriptWriteRecord } from './kernel'
import { documentationText, listScriptDocuments, getScriptDocument } from './documentation'

/** One connected MCP server as the script sees it — deliberately trimmed:
 *  config/secrets never enter the sandbox, only what a script needs to choose
 *  a tool. `requireApproval` is surfaced so a script can tell which servers the
 *  user gated (the approval card warns about the same set). */
export interface ScriptMcpServerInfo {
  id: string
  name: string
  status: string
  requireApproval: boolean
  tools: Array<{ name: string; description: string }>
}

export interface ScriptServices {
  readFile: (filePath: string) => Promise<string | null>
  writeFile: (input: { filePath: string; content: string; append?: boolean }) => Promise<{ success: boolean; error?: string }>
  editFile: (input: { filePath: string; oldStr: string; newStr: string; multi: boolean }) => Promise<{
    success: boolean
    replacements: number
    error?: string
    contextAfter?: { startLine: number; text: string }
  }>
  listDir: (dirPath: string) => Promise<{ entries: Array<{ name: string; path: string; isDir: boolean }> } | null>
  fileStat: (filePath: string) => Promise<{ size: number; birthtime: string; mtime: string; isDirectory: boolean } | null>
  searchWorkspace: (input: {
    query: string
    dir: string
    caseSensitive?: boolean
    maxResults?: number
    regex?: boolean
    include?: string[]
    exclude?: string[]
    context?: number
    outputMode?: 'content' | 'files_with_matches' | 'count'
  }) => Promise<{ ok: boolean; lines?: string[]; truncated?: boolean; error?: string }>
  findFiles: (input: { dir: string; pattern?: string; maxDepth?: number; type?: 'f' | 'd'; maxResults?: number }) => Promise<{
    ok: boolean
    paths?: string[]
    truncated?: boolean
    error?: string
  }>
  executeCommand: (command: string, cwd?: string, timeoutMs?: number) => Promise<string>
  executeBackground: (command: string, cwd?: string, name?: string) => Promise<{ pid: number; processId: string }>
  execLogs: (pid: number, tailBytes?: number) => Promise<string | null>
  execKill: (pid: number) => Promise<boolean>
  execList: () => Promise<Array<{ pid: number; command?: string; startedAt?: number }>>
  gitInvoke: (action: GitAction) => Promise<unknown>
  browserExecute: (cmd: BrowserCommand) => Promise<BrowserCommandResult>
  /** MCP servers visible to the script (2026-12-02): production maps
   *  serverManager.listServers() down to this shape. No renderer round-trip —
   *  the main process already owns the connections. */
  mcpListServers: () => Array<ScriptMcpServerInfo>
  /** Call one MCP tool. Production: serverManager.callTool (owns the missing
   *  server / not-connected guards and the 10MB result cap); the facade turns
   *  `success: false` into a throw so scripts see one error convention. */
  mcpCallTool: (serverId: string, toolName: string, args: Record<string, unknown>) => Promise<{
    success: boolean
    result?: unknown
    error?: string
  }>
  /** Session workspace root — the default for listDir/git/searchContent.
   *  Undefined outside a session context (methods then demand explicit
   *  paths/cwd instead of landing somewhere random). */
  workspaceDir: () => string | undefined
  /** The sub-agent instruction-file predicate (production:
   *  isProjectInstructionsPath) — consulted only when denyInstructionWrites
   *  is set. Optional: absent = never denied (tests of unrelated arms). */
  isInstructionPath?: (filePath: string, workspaceDir?: string) => boolean
  /** The shell file-write scanner (production: detectShellFileWrite) — the
   *  exec tool's same rule, enforced at the facade's shell channel too. */
  shellWriteTrip?: (command: string) => string | null
}

export interface ScriptFacadeDeps {
  /** Conversation scope — browser tabs and background pids key off it. */
  scopeId?: string
  /** Kernel-owned side channel: every successful facade write lands here so
   *  the engine can fold them into the session file ledger after the run. */
  noteWrite: (path: string, kind: ScriptWriteRecord['kind']) => void
  emitImage: (image: FacadeImage) => void
  /** 子代理拒写臂（PLAN-code-mode）：script 的 workspace.write/edit 不走
   *  execution-flow 的 write 档 partitionWrites（script 是 exec 档块），不堵
   *  这里它就是子代理改 AGENTS.md 的旁路（shell 重定向已拦，写原语必须同拦）。
   *  渲染端 executor 从 opts.spawnedToolset 传入。 */
  denyInstructionWrites?: boolean
  services: ScriptServices
}

export interface ScriptFacade {
  agent: object
}

const INSTRUCTION_REJECTION =
  '子代理无权修改项目指令文件（AGENTS.md / .pulsemind/AGENTS.md）——它是用户所有的工作区约定，修订须由用户提出。请完成你自己的节点工作；如认为约定需要修订，在你的报告里向父代理建议。'

export function createScriptFacade(deps: ScriptFacadeDeps): ScriptFacade {
  const s = deps.services

  const requireWorkspaceDir = (): string => {
    const dir = s.workspaceDir()
    if (!dir) throw new Error('当前无会话工作区：请传入显式绝对路径 / cwd 参数')
    return dir
  }

  const instructionGuard = (filePath: string): void => {
    if (deps.denyInstructionWrites && s.isInstructionPath?.(filePath, s.workspaceDir()) === true) {
      throw new Error(INSTRUCTION_REJECTION)
    }
  }

  const shellGuard = (command: string): void => {
    // Same rule as the exec tool (both dispatch points there): the script's
    // shell channel is for COMMANDS; file writes go through agent.workspace —
    // a redirect/heredoc/tee here would bypass the ledger and the write jail's
    // bookkeeping. Approval released the script, it does not launder this.
    const trip = deps.services.shellWriteTrip?.(command)
    if (trip) throw new Error(`检测到 shell 写文件操作（${trip}）。脚本内请改用 await agent.workspace.write(path, content) 写文件——shell 通道只跑命令，写文件的重定向会绕过改动台账与路径监狱的记账。`)
  }

  const workspace = guardMembers({
    read: async (filePath: string): Promise<string> => {
      const text = await s.readFile(filePath)
      if (text === null) throw new Error(`无法读取：${filePath}（不存在，或被沙盒拒绝——deny-roots 见 documentation 的 safety 节）`)
      return text
    },
    write: async (filePath: string, content: string, opts?: { append?: boolean }): Promise<{ path: string; kind: ScriptWriteRecord['kind'] }> => {
      instructionGuard(filePath)
      const before = await s.fileStat(filePath)
      const r = await s.writeFile({ filePath, content, append: opts?.append })
      if (!r.success) throw new Error(r.error || `写入失败：${filePath}`)
      const kind: ScriptWriteRecord['kind'] = before ? 'modified' : 'created'
      deps.noteWrite(filePath, kind)
      return { path: filePath, kind }
    },
    edit: async (filePath: string, oldStr: string, newStr: string, opts?: { multi?: boolean }): Promise<{ path: string; replacements: number; contextAfter?: { startLine: number; text: string } }> => {
      instructionGuard(filePath)
      const r = await s.editFile({ filePath, oldStr, newStr, multi: opts?.multi ?? false })
      if (!r.success) throw new Error(r.error || `编辑失败：${filePath}`)
      deps.noteWrite(filePath, 'modified')
      return { path: filePath, replacements: r.replacements, contextAfter: r.contextAfter }
    },
    listDir: async (dirPath?: string) => (await s.listDir(dirPath ?? requireWorkspaceDir()))?.entries ?? [],
    stat: async (filePath: string) => s.fileStat(filePath),
    searchContent: async (
      query: string,
      opts?: {
        dir?: string
        caseSensitive?: boolean
        maxResults?: number
        regex?: boolean
        include?: string[]
        exclude?: string[]
        context?: number
        outputMode?: 'content' | 'files_with_matches' | 'count'
      },
    ) =>
      s.searchWorkspace({
        query,
        dir: opts?.dir ?? requireWorkspaceDir(),
        caseSensitive: opts?.caseSensitive,
        maxResults: opts?.maxResults,
        regex: opts?.regex,
        include: opts?.include,
        exclude: opts?.exclude,
        context: opts?.context,
        outputMode: opts?.outputMode,
      }),
    /** 文件名搜索（2026-11-29 与 find 工具同源）：basename glob 大小写不敏感。 */
    findFiles: async (opts?: { dir?: string; pattern?: string; maxDepth?: number; type?: 'f' | 'd'; maxResults?: number }) => {
      const r = await s.findFiles({ dir: opts?.dir ?? requireWorkspaceDir(), pattern: opts?.pattern, maxDepth: opts?.maxDepth, type: opts?.type, maxResults: opts?.maxResults })
      if (!r.ok) throw new Error(r.error || `查找失败：${opts?.dir ?? ''}`)
      return { paths: r.paths ?? [], truncated: r.truncated === true }
    },
  }, 'agent.workspace', '（文件工具的脚本形态：同样的路径监狱与审计；write 会记入本会话改动清单）')

  const shell = guardMembers({
    exec: async (command: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<string> => {
      shellGuard(command)
      return s.executeCommand(command, opts?.cwd, opts?.timeoutMs)
    },
    background: async (command: string, opts?: { cwd?: string; name?: string }): Promise<{ pid: number; processId: string }> => {
      shellGuard(command)
      return s.executeBackground(command, opts?.cwd, opts?.name)
    },
    logs: async (pid: number, tailBytes?: number) => s.execLogs(pid, tailBytes),
    kill: async (pid: number) => s.execKill(pid),
    list: async () => s.execList(),
  }, 'agent.shell', '（命令的脚本形态：同样的持久 shell 与审计；文件写入请用 agent.workspace.write——重定向/heredoc/tee 在这里会被拒绝）')

  const git = guardMembers({
    status: async (cwd?: string) => s.gitInvoke({ action: 'status', cwd: cwd ?? requireWorkspaceDir() }),
    diff: async (cwd?: string, opts?: { files?: string[]; staged?: boolean; statOnly?: boolean }) =>
      s.gitInvoke({ action: 'diff', cwd: cwd ?? requireWorkspaceDir(), files: opts?.files, staged: opts?.staged, statOnly: opts?.statOnly }),
    log: async (cwd?: string, n?: number) => s.gitInvoke({ action: 'log', cwd: cwd ?? requireWorkspaceDir(), n }),
    commit: async (message: string, cwd?: string, files?: string[]) =>
      s.gitInvoke({ action: 'commit', cwd: cwd ?? requireWorkspaceDir(), message, files }),
    restore: async (files: string[], cwd?: string) => s.gitInvoke({ action: 'restore', cwd: cwd ?? requireWorkspaceDir(), files }),
  }, 'agent.git')

  const browserFacade = createBrowserFacade({
    execute: s.browserExecute,
    emitImage: deps.emitImage,
  })

  const documentation = Object.assign(
    async () => documentationText(),
    {
      list: async () => listScriptDocuments(),
      get: async (name: string) => {
        const body = getScriptDocument(name)
        if (!body) throw new Error(`文档不存在：${name}（用 agent.documentation.list() 查看）`)
        return body
      },
    },
  )

  // MCP（2026-12-02，user ruling「A 整卡覆盖」）：直连主进程的 serverManager，
  // 不经渲染端反查。整脚本一张 exec 卡覆盖这些调用——包括配置了
  // requireApproval 的服务器（卡上会列出它们，脚本内部不再逐调用弹卡）。
  const mcp = guardMembers(
    {
      listServers: async (): Promise<ScriptMcpServerInfo[]> => s.mcpListServers(),
      call: async (serverId: string, toolName: string, args?: Record<string, unknown>): Promise<unknown> => {
        const r = await s.mcpCallTool(serverId, toolName, args ?? {})
        if (!r.success) throw new Error(r.error || `MCP 调用失败：${serverId} / ${toolName}`)
        return r.result
      },
    },
    'agent.mcp',
    '（先 listServers() 看已连接服务器与工具；call(serverId, toolName, args) 的 args 就是该工具 schema 描述的 JSON 对象。整个脚本一张授权卡同时覆盖这些调用）',
  )

  const agent = guardMembers(
    {
      workspace,
      shell,
      git,
      mcp,
      // The full browser surface, composed: tabs/locators/screenshot/evaluate… —
      // its own documentation lives at agent.browsers.documentation.
      browsers: browserFacade.agent.browsers,
      playwright: browserFacade.agent.playwright,
      sleep: guardCallable(async (ms: number) => sleepPromise(ms), 'agent.sleep', `（单次 ≤${SCRIPT_MAX_SLEEP_MS / 1000}s；更长的等待交给 wall-clock 预算或后台任务轮询）`),
      documentation,
    },
    'agent',
  )

  return { agent }
}

function sleepPromise(ms: number): Promise<void> {
  const budget = Math.min(Math.max(Math.round(ms), 0), SCRIPT_MAX_SLEEP_MS)
  return new Promise((resolve) => setTimeout(resolve, budget))
}
