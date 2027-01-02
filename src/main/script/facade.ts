// ── Script facade composition root (PLAN-code-mode M1) ──
// The `agent` object graph the script sandbox sees. Every method funnels into
// the SAME service seams the built-in tools use, so the path jail, deny-roots,
// the audit trail and the URL whitelist all hold no matter what the script
// says — the facade adds no new power, it only repackages existing tool
// surface as callable functions.
//
// v1 domains (PLAN-code-mode 裁定): workspace / shell / git / browsers / sleep
// / documentation. http (2026-12-31, OpenCode 2.7「webfetch 并入 Code Mode」
// 同款): 出网进脚本——同一条 performSimpleFetch 通道（SSRF 校验/50MB 帽），
// 权限不另开卡（独立 webfetch 本是无人值守 system tool，整脚本 exec 卡覆盖）。
// NOT in: ask_user, plan/todos, spawn_agent (turn-state and
// interaction tools have no meaning inside a script), engine meta tools,
// install, page_* (extension reverse RPC), ocr/office (later).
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
import { SCRIPT_DEFAULT_TIMEOUT_MS, SCRIPT_MAX_SLEEP_MS } from './kernel'
import type { ScriptLineDelta, ScriptWriteRecord } from './kernel'
import { documentationText, listScriptDocuments, getScriptDocument } from './documentation'
import { helpText, teachTypeError } from './signatures'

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
  executeBackground: (command: string, cwd?: string, name?: string, timeoutMs?: number) => Promise<{ pid: number; processId: string }>
  execLogs: (pid: number, tailBytes?: number) => Promise<string | null>
  execKill: (pid: number) => Promise<boolean>
  execList: () => Promise<Array<{ pid: number; command?: string; startedAt?: number }>>
  gitInvoke: (action: GitAction) => Promise<unknown>
  /** 网页/HTTP 抓取（2026-12-31）：production = performSimpleFetch——与
   *  webfetch 独立工具同一条通道（validateRequestUrl 的 SSRF 校验、50MB 帽、
   *  可调超时）。null = 被拒/超时/过大/HTTP 失败（facade 转 throw）。 */
  fetchText: (
    url: string,
    opts?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
  ) => Promise<string | null>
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
   *  the engine can fold them into the session file ledger after the run. The
   *  optional delta is the op's ± when knowable (new file / append / edit). */
  noteWrite: (path: string, kind: ScriptWriteRecord['kind'], delta?: ScriptLineDelta) => void
  /** Kernel-owned side channel: every successful facade read lands here so
   *  execScript can put the path into the session read-before-write ledger
   *  after the run settles (the script's reads license later direct edits). */
  noteRead?: (path: string) => void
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
  /** 本实例（每次运行新建）的 facade 调用计数——kernel 据此落 ROI 脚注
   *  （「1 次调用完成 N 个操作」，2026-12-08 首用成功率刀）。documentation /
   *  help / sleep 不计：它们不是被省掉的工具往返。 */
  opCount: () => number
}

const INSTRUCTION_REJECTION =
  '子代理无权修改项目指令文件（AGENTS.md / .pulsemind/AGENTS.md）——它是用户所有的工作区约定，修订须由用户提出。请完成你自己的节点工作；如认为约定需要修订，在你的报告里向父代理建议。'

/** Same line-count rule as the direct tools (tool-executors `countTextLines`):
 *  a trailing newline does not open a new line. */
function countContentLines(text: string): number {
  if (text === '') return 0
  const n = text.split('\n').length
  return text.endsWith('\n') ? n - 1 : n
}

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
      deps.noteRead?.(filePath)
      return text
    },
    write: async (filePath: string, content: string, opts?: { append?: boolean }): Promise<{ path: string; kind: ScriptWriteRecord['kind'] }> => {
      instructionGuard(filePath)
      const before = await s.fileStat(filePath)
      const r = await s.writeFile({ filePath, content, append: opts?.append })
      if (!r.success) throw new Error(r.error || `写入失败：${filePath}`)
      const kind: ScriptWriteRecord['kind'] = before ? 'modified' : 'created'
      // 可计形态与直接 write 工具同口径：新建整文件 / 追加 = 全加行；覆盖已有
      // 文件（未读旧内容）仍不可计——让 delta 缺席，粘性规则如实报未知。
      const delta: ScriptLineDelta | undefined = opts?.append === true || !before
        ? { added: countContentLines(String(content)), removed: 0 }
        : undefined
      deps.noteWrite(filePath, kind, delta)
      return { path: filePath, kind }
    },
    edit: async (filePath: string, oldStr: string, newStr: string, opts?: { multi?: boolean }): Promise<{ path: string; replacements: number; contextAfter?: { startLine: number; text: string } }> => {
      instructionGuard(filePath)
      const r = await s.editFile({ filePath, oldStr, newStr, multi: opts?.multi ?? false })
      if (!r.success) throw new Error(r.error || `编辑失败：${filePath}`)
      // 与直接 edit 工具同口径（tool-executors 的 countTextLines × replacements）：
      // 本段脚本对文件的 edit 从此可计行，不再让整行产物被粘性规则打成未知。
      const times = r.replacements ?? 1
      deps.noteWrite(filePath, 'modified', {
        added: countContentLines(String(newStr)) * times,
        removed: countContentLines(String(oldStr)) * times,
      })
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
    ): Promise<{ lines: string[]; truncated: boolean }> => {
      const dir = opts?.dir ?? requireWorkspaceDir()
      const r = await s.searchWorkspace({
        query,
        dir,
        caseSensitive: opts?.caseSensitive,
        maxResults: opts?.maxResults,
        regex: opts?.regex,
        include: opts?.include,
        exclude: opts?.exclude,
        context: opts?.context,
        outputMode: opts?.outputMode,
      })
      // 与 findFiles/read/write/edit 同一错误约定（2026-12-19）：!ok 抛错，
      // 不再把 { ok:false, error } 原样交回脚本（模型随后 .lines.slice 崩成 TypeError）。
      if (!r.ok) throw new Error(r.error || `搜索失败：${dir}`)
      return { lines: r.lines ?? [], truncated: r.truncated === true }
    },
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
    background: async (command: string, opts?: { cwd?: string; name?: string; timeoutMs?: number }): Promise<{ pid: number; processId: string }> => {
      shellGuard(command)
      return s.executeBackground(command, opts?.cwd, opts?.name, opts?.timeoutMs)
    },
    logs: async (pid: number, tailBytes?: number) => s.execLogs(pid, tailBytes),
    kill: async (pid: number) => s.execKill(pid),
    list: async () => s.execList(),
  }, 'agent.shell', '（命令的脚本形态：同样的持久 shell 与审计；文件写入请用 agent.workspace.write——重定向/heredoc/tee 在这里会被拒绝）')

  const git = guardMembers({
    status: async (cwd?: string) => s.gitInvoke({ action: 'status', cwd: cwd ?? requireWorkspaceDir() }),
    diff: async (cwd?: string, opts?: { files?: string[]; staged?: boolean; statOnly?: boolean; fromRef?: string; toRef?: string }) =>
      s.gitInvoke({ action: 'diff', cwd: cwd ?? requireWorkspaceDir(), files: opts?.files, staged: opts?.staged, statOnly: opts?.statOnly, fromRef: opts?.fromRef, toRef: opts?.toRef }),
    log: async (cwd?: string, n?: number) => s.gitInvoke({ action: 'log', cwd: cwd ?? requireWorkspaceDir(), n }),
    commit: async (message: string, cwd?: string, files?: string[]) =>
      s.gitInvoke({ action: 'commit', cwd: cwd ?? requireWorkspaceDir(), message, files }),
    restore: async (files: string[], cwd?: string) => s.gitInvoke({ action: 'restore', cwd: cwd ?? requireWorkspaceDir(), files }),
    worktreeList: async (cwd?: string) => s.gitInvoke({ action: 'worktree_list', cwd: cwd ?? requireWorkspaceDir() }),
    worktreeAdd: async (branch: string, cwd?: string, baseRef?: string, path?: string) =>
      s.gitInvoke({
        action: 'worktree_add',
        cwd: cwd ?? requireWorkspaceDir(),
        ...(path && path.trim() ? { path } : {}),
        branch,
        baseRef,
      }),
  }, 'agent.git')

  // HTTP（2026-12-31，OpenCode 2.7「webfetch 并入 Code Mode」同款）：出网走
  // webfetch 同一条 performSimpleFetch 通道（SSRF 校验/50MB 帽/30s 默认超时），
  // 权限面不另开——整脚本一张 exec 卡覆盖（独立 webfetch 本是无人值守 system
  // tool，不弹卡，两者语义一致）。脚本里没有裸 fetch——出网只走这里。
  const http = guardMembers(
    {
      fetch: async (
        url: string,
        opts?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
      ): Promise<string> => {
        const target = String(url ?? '').trim()
        if (!target) throw new Error('url is required')
        const method = String(opts?.method || 'GET').toUpperCase()
        const r = await s.fetchText(target, { ...opts, method })
        if (r === null) throw new Error(`抓取失败：${target}（被 SSRF 拒绝、超时、超过 50MB 或 HTTP 错误——详情见主进程 [API-Proxy] 日志）`)
        return r
      },
    },
    'agent.http',
    '（网页/HTTP 请求的脚本形态：与 webfetch 同一条 SSRF 校验通道，默认 30s 超时（timeoutMs 可调 1s–300s）、50MB 帽；返回正文文本，失败 throw）',
  )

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

  // ── telemetry + recipes（2026-12-08 首用成功率刀）──
  // telemetry：代理叠在 guardMembers 外层——未知成员仍在内层报菜单，这里只
  // 包「取到的函数」：每次调用计数（喂 kernel 的 ROI 脚注），TypeError（实参
  // 形状错，「盲写」最常见的死法）上贴签名教学。教学与计数都不改变行为。
  const ops = { n: 0 }
  const telemetrySeen = new WeakMap<object, object>()

  /** documentation / help / sleep 不计数：不是被省掉的工具往返；对它们做
   *  TypeError 签名教学也无意义（它们的失败本来就是教学性 Error）。 */
  const UNCOUNTED = (key: string): boolean =>
    key === 'agent.documentation' || key.startsWith('agent.documentation.') || key === 'agent.help' || key === 'agent.sleep'

  const countedFn = (fn: (...args: unknown[]) => unknown, key: string): ((...args: unknown[]) => unknown) =>
    UNCOUNTED(key)
      ? fn
      : async (...args: unknown[]) => {
        ops.n++
        try {
          return await fn(...args)
        } catch (err) {
          if (err instanceof TypeError) teachTypeError(err, key)
          throw err
        }
      }

  const telemetry = <T extends object>(target: T, prefix: string): T => {
    const hit = telemetrySeen.get(target)
    if (hit) return hit as T
    const proxied = new Proxy(target, {
      get(t, prop, receiver) {
        if (typeof prop === 'symbol') return Reflect.get(t, prop, receiver)
        const v = Reflect.get(t, prop, receiver)
        if (typeof v === 'function') {
          const key = `${prefix}.${String(prop)}`
          // 带自身成员的 callable（documentation = Object.assign(fn, {list,get})）
          // 不能整体包成 async fn——成员会丢；交给递归代理，调用走默认 apply。
          return Object.keys(v as object).length > 0
            ? telemetry(v as object, key)
            : countedFn(v as (...args: unknown[]) => unknown, key)
        }
        if (v !== null && typeof v === 'object') return telemetry(v as object, `${prefix}.${String(prop)}`)
        return v
      },
    })
    telemetrySeen.set(target, proxied)
    return proxied
  }

  const pxWorkspace = telemetry(workspace, 'agent.workspace')
  const pxShell = telemetry(shell, 'agent.shell')
  const pxGit = telemetry(git, 'agent.git')
  const pxHttp = telemetry(http, 'agent.http')
  const pxMcp = telemetry(mcp, 'agent.mcp')
  const pxBrowsers = telemetry(browserFacade.agent.browsers, 'agent.browsers')
  const pxPlaywright = telemetry(browserFacade.agent.playwright, 'agent.playwright')

  // recipes：把手册里回报最高的三个编排形状做成「填参」——模型不再盲写循环。
  // 全部经由 px*（计数/教学代理）实现，ROI 脚注里每个底层调用都如实计数。
  const RECIPES_MAX_FILES = 200

  const clampNum = (v: number | undefined, lo: number, hi: number, dflt: number): number =>
    Math.min(Math.max(Math.round(Number(v) || dflt), lo), hi)

  const recipes = guardMembers(
    {
      batchReplace: async (opts?: { dir?: string; include?: string; from?: string; to?: string; maxFiles?: number }) => {
        const from = opts?.from
        if (typeof from !== 'string' || from.length === 0) {
          throw new Error("batchReplace 需要 from（被替换的精确串）与 to（替换串）：batchReplace({ include: '*.md', from: 'a', to: 'b' })")
        }
        const to = typeof opts?.to === 'string' ? opts.to : ''
        const dir = opts?.dir ?? requireWorkspaceDir()
        const found = await pxWorkspace.findFiles({ dir, pattern: opts?.include })
        const paths = found.paths.slice(0, clampNum(opts?.maxFiles, 1, RECIPES_MAX_FILES, 50))
        const changed: Array<{ path: string; replacements: number }> = []
        const failed: Array<{ path: string; error: string }> = []
        for (const p of paths) {
          try {
            const text = await pxWorkspace.read(p)
            if (!text.includes(from)) continue
            const r = await pxWorkspace.edit(p, from, to, { multi: true })
            changed.push({ path: p, replacements: r.replacements })
          } catch (err) {
            // 逐文件失败不中断整批——「脚本全有或全无」正是模型回避脚本的原因。
            failed.push({ path: p, error: err instanceof Error ? err.message : String(err) })
          }
        }
        return {
          scanned: paths.length,
          total: found.paths.length,
          changed,
          failed,
          truncated: found.truncated || found.paths.length > paths.length,
        }
      },

      readAll: async (pathsOrOpts?: string[] | { dir?: string; include?: string; maxFiles?: number }) => {
        const max = clampNum(Array.isArray(pathsOrOpts) ? undefined : pathsOrOpts?.maxFiles, 1, RECIPES_MAX_FILES, 50)
        let paths: string[]
        let truncated: boolean
        if (Array.isArray(pathsOrOpts)) {
          paths = pathsOrOpts.slice(0, max)
          truncated = pathsOrOpts.length > paths.length
        } else {
          const dir = pathsOrOpts?.dir ?? requireWorkspaceDir()
          const found = await pxWorkspace.findFiles({ dir, pattern: pathsOrOpts?.include })
          paths = found.paths.slice(0, max)
          truncated = found.truncated || found.paths.length > paths.length
        }
        const settled = await Promise.allSettled(paths.map(async (p) => ({ path: p, text: String(await pxWorkspace.read(p)) })))
        const files: Array<{ path: string; text: string }> = []
        const errors: Array<{ path: string; error: string }> = []
        settled.forEach((s, i) => {
          if (s.status === 'fulfilled') files.push(s.value)
          else errors.push({ path: paths[i], error: s.reason instanceof Error ? s.reason.message : String(s.reason) })
        })
        return { files, errors, truncated }
      },

      pollUntil: async (opts?: { command?: string; cwd?: string; pattern?: string | RegExp; intervalMs?: number; timeoutMs?: number; name?: string }) => {
        if (typeof opts?.command !== 'string' || opts.command.length === 0) throw new Error('pollUntil 需要 command（要后台跑的命令）')
        const pattern = opts?.pattern
        if (typeof pattern !== 'string' && !(pattern instanceof RegExp)) {
          throw new Error("pollUntil 需要 pattern（轮询日志直到它出现——RegExp 或字符串）：pollUntil({ command: 'npm test', pattern: /passed|failed/i })")
        }
        let re: RegExp
        try {
          re = pattern instanceof RegExp ? pattern : new RegExp(pattern)
        } catch {
          throw new Error(`pollUntil 的 pattern 不是合法正则：${String(pattern)}`)
        }
        const { pid } = await pxShell.background(opts.command, { cwd: opts?.cwd, name: opts?.name })
        const interval = clampNum(opts?.intervalMs, 200, SCRIPT_MAX_SLEEP_MS, 2000)
        const deadline = Date.now() + clampNum(opts?.timeoutMs, 1_000, SCRIPT_DEFAULT_TIMEOUT_MS, SCRIPT_DEFAULT_TIMEOUT_MS)
        let logs = ''
        while (Date.now() < deadline) {
          await sleepPromise(interval)
          logs = (await pxShell.logs(pid)) ?? ''
          if (re.test(logs)) return { matched: true, pid, logs }
        }
        const killed = await pxShell.kill(pid)
        return { matched: false, pid, killed, logs }
      },
    },
    'agent.recipes',
    "（常用编排的填参形态：批量替换 / 批量读 / 后台轮询到 pattern 出现——不用自己写循环；签名与示例见 help('recipes')）",
  )

  const agent = guardMembers(
    {
      workspace: pxWorkspace,
      shell: pxShell,
      git: pxGit,
      http: pxHttp,
      mcp: pxMcp,
      // The full browser surface, composed: tabs/locators/screenshot/evaluate… —
      // its own documentation lives at agent.browsers.documentation.
      browsers: pxBrowsers,
      playwright: pxPlaywright,
      recipes,
      sleep: guardCallable(async (ms: number) => sleepPromise(ms), 'agent.sleep', `（单次 ≤${SCRIPT_MAX_SLEEP_MS / 1000}s；更长的等待交给 wall-clock 预算或后台任务轮询）`),
      documentation,
      help: guardCallable(async (path?: string) => helpText(path), 'agent.help', "（单方法签名+示例：help('workspace.write')；一域：help('workspace')；全部条目：help()）"),
    },
    'agent',
  )

  return { agent, opCount: () => ops.n }
}

function sleepPromise(ms: number): Promise<void> {
  const budget = Math.min(Math.max(Math.round(ms), 0), SCRIPT_MAX_SLEEP_MS)
  return new Promise((resolve) => setTimeout(resolve, budget))
}

// ── shell.exec 结果组装（2026-12-27 cwd 回显）──
// service.ts 的收集器调它；纯函数放这里（facade.ts）是为了 vitest 直驱——
// service.ts 拖 SQLite 不可导入。cwdAfter 是命令执行后持久 shell 的目录
// （PLAN-lazy-tool-call §13-A 的 exec 工具 `Cwd:` 头同源信号）：`cd x; cmd`
// 用 `;` 连接时 cd 失败后 cmd 会在旧目录照跑报成功，没有这行回显模型无从
// 发现。host 不报 cwd（崩溃前无记录、旧桥）时整行缺席——同 formatExecResult
// 的「absent when the host does not report it」约定。
export interface ScriptShellOutcome {
  code: number | null
  signal: string | null
  errMsg: string | null
  /** 命令执行后的 shell cwd（terminal exit sink 第 4 参）；缺席 = 不显示。 */
  cwdAfter?: string
}

export function formatScriptShellOutput(out: string, r: ScriptShellOutcome): string {
  let suffix = ''
  if (r.code !== null && r.code !== 0) suffix += `\n[exit code ${r.code}${r.signal ? ` (${r.signal})` : ''}]`
  if (r.errMsg) suffix += `\n[error] ${r.errMsg}`
  if (r.cwdAfter) suffix += `\n[cwd: ${r.cwdAfter}]`
  return out + suffix
}
