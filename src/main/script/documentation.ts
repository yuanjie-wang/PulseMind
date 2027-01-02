// ── Script mode documentation (PLAN-code-mode M1) ──
// Same tiered shape as the browser runtime's docs (documentation.ts): included
// documents ride with `agent.documentation()` (read once per task); lookup
// documents cost one explicit `agent.documentation.get(name)`. The bodies are
// baked into the bundle — this IS the fallback. The browser domain documents
// itself (agent.browsers.documentation); only the script-native domains are
// documented here.

export interface ScriptDocument {
  name: string
  title: string
  mode: 'included' | 'lookup'
  body: string
}

const OVERVIEW_BODY = `## Script sandbox overview

- Your JS runs in a fresh, stateless sandbox per call: serial dependencies chain with await, INDEPENDENT calls fan out with Promise.all, loops/filters/retries are plain JavaScript — intermediate data stays in YOUR variables and never enters the conversation. Return (or console.log) only what the next decision actually needs.
- Sandbox globals: agent (the facade), console, emitImage(base64, mime?), plus a few PURE-DATA builtins — TextEncoder, TextDecoder, atob, btoa, structuredClone (UTF-8 byte counts go through new TextEncoder().encode(s).length; there is NO Buffer). NO require/process/fs/net and NO timers — network egress goes through agent.http.fetch (same channel as the webfetch tool); wait with await agent.sleep(ms) (capped 30s/call); long jobs go to shell.background + poll logs.
- The return value is serialized to JSON (bare strings stay bare) and capped (~256KB). Over the cap the FULL value is auto-saved to a scratch file and the result carries its path — read it back (paging) instead of re-running the script. Keep returns distilled anyway.
- An unknown member never gives a bare TypeError: the error lists what that object actually has. Read the menu; do not guess twice.
- Signatures on demand: await agent.help('workspace.write') prints that method's signature + one example (help('workspace') for a whole domain, help() for everything). Common orchestrations ship as fill-in recipes — agent.recipes.batchReplace / readAll / pollUntil (help('recipes')).
- Workspace-relative paths and default cwd resolve to THIS conversation's workspace. Absolute paths work anywhere the sandbox allows reads.`

const SAFETY_BODY = `## Safety boundaries

- The whole script runs as ONE exec-tier operation: depending on the conversation's 授权档 it may ask the user once before running (「运行脚本」). Inside the script there are no further prompts — MCP calls (agent.mcp) ride this same card, including servers configured with requireApproval (the card names them before you run). Do not design around asking.
- File writes go through the same path jail as the write tool: outside the workspace they are refused. Reads are allowed everywhere except deny-roots (~/.ssh, ~/.aws, ~/.gnupg, ~/.pulsemind, keychains).
- shell.exec rejects file-writing redirects (>, >>, heredoc, tee) — write files with agent.workspace.write. This is the same rule the exec tool enforces.
- Network egress is agent.http.fetch — the SAME channel the webfetch tool uses: SSRF-validated (private/loopback addresses refused), 30s default timeout (timeoutMs adjustable), 50MB response cap. It raises no separate card (webfetch is an unattended system tool; the script's single exec card covers the run).
- shell commands run in the session's persistent shell (cwd carries over; every exec result ends with a [cwd: <dir>] line showing the directory AFTER the command — a failed cd (e.g. "cd x; cmd") is visible there; prefer explicit cwd). Everything is audited.
- Browser tabs belong to this conversation; every state-changing browser command is audited.`

const WORKSPACE_BODY = `## agent.workspace (lookup)

- read(path) → file text; throws on missing/denied (catch it in the script to probe).
- write(path, content, { append? }?) → { path, kind: 'created'|'modified' } — lands in the session 改动 list (workspace tree coloring).
- edit(path, oldStr, newStr, { multi? }?) → { path, replacements } — exact string replace; multi=true replaces all occurrences.
- listDir(dir?) → [{ name, path, isDir }] of ONE level (default: the workspace root).
- stat(path) → { size, birthtime, mtime, isDirectory } | null.
- searchContent(query, { dir?, caseSensitive?, maxResults? }) → { lines: ['path:line:text', …], truncated } — fixed-string rg over the workspace (default root), capped (default 200); throws on rg errors (bad regex/glob, missing path).

Patterns: batch transform = listDir → read each → transform in JS → write back — three tool calls total, zero intermediate text in context.`

const SHELL_BODY = `## agent.shell (lookup)

- exec(command, { cwd?, timeoutMs? }) → stdout+stderr string, ending with a [cwd: <dir>] line (the persistent shell's directory AFTER the command — a failed "cd x; cmd" shows the old dir there). File-writing redirects are REFUSED — use agent.workspace.write.
- background(command, { cwd?, name?, timeoutMs? }) → { pid, processId } — returns immediately; poll with logs(pid), stop with kill(pid), list with list(). Optional timeoutMs is a wall-clock kill limit (absent = unlimited).
- logs(pid, tailBytes?) → recent output (null when unknown). kill(pid) → boolean. list() → this conversation's background tasks.

Patterns: long builds/tests = background(...) → loop { await agent.sleep(2000); const t = logs(pid); if (/done|failed/.test(t)) break } — the loop lives in YOUR script, not in the conversation.`

const GIT_BODY = `## agent.git (lookup)

- status(cwd?) → { isRepo, branch, ahead, behind, staged, unstaged, untracked, conflict }.
- diff(cwd?, { files?, staged?, statOnly? }?) — statOnly=true for the cheap file-level pass before reading full diffs.
- log(cwd?, n?) — commits, newest first. commit(message, cwd?, files?) — stage+commit; restore(files, cwd?) — discard.
- Default cwd = this conversation's workspace; pass an explicit cwd to operate on another repo (read-only across repos is fine; commits elsewhere deserve a second thought).`

const HTTP_BODY = `## agent.http (lookup)

- fetch(url, { method?, headers?, body?, timeoutMs? }?) → 响应正文文本。与独立 webfetch 工具同一条通道：同样的 SSRF 校验（内网/环回地址被拒）、默认 30s 超时（timeoutMs 可调，钳 1s–300s）、50MB 响应帽；被拒/超时/超大/HTTP 非 2xx 一律 throw（错误文本带原因提示，详情在主进程 [API-Proxy] 日志）。
- 脚本里没有裸 fetch 全局——出网只走这里。取回后在你的脚本里解析/过滤，只把需要的部分 return 进对话：抓 5 个页面再 return 一段摘要，比 5 次独立 webfetch 省 4 次往返。
- headers 可带 Authorization 等自定义头；GET 之外的方法传 method: 'POST' + body 字符串。

Patterns: 抓 JSON 接口并只回要点——const j = JSON.parse(await agent.http.fetch(url)); return j.items.map(x => x.name).slice(0, 10)。`

const MCP_BODY = `## agent.mcp (lookup)

- listServers() → [{ id, name, status, requireApproval, tools: [{ name, description }] }] — every registered MCP server; only status === 'connected' ones are callable.
- call(serverId, toolName, args?) → the raw MCP tool result exactly as the server sent it (usually { content: [{ type: 'text', text }] }). Throws on failure: unknown server, not connected, tool error, or a result over the 10MB cap.
- args is the plain JSON object the tool's input schema describes. listServers() gives you names + descriptions; that is usually enough to pick a tool and shape the arguments.
- Approval: the whole script is ONE exec-tier card. MCP calls inside it do NOT raise their own cards — including servers configured with requireApproval, which the card names before you run. 「本会话总是允许脚本」 covers them for the rest of the session. Design scripts as an already-approved batch: there is no way to ask mid-script.`

const PATTERNS_BODY = `## Script patterns (lookup)

- Fan out independent reads: const [a, b] = await Promise.all([agent.workspace.read(p1), agent.workspace.read(p2)]).
- Batch transform: const files = (await agent.workspace.listDir(dir)).filter(e => !e.isDir && e.name.endsWith('.md')); for (const f of files) { const t = await agent.workspace.read(f.path); await agent.workspace.write(f.path, t.replaceAll(old, nu)) }.
- Distill before returning: searchContent(...) → filter lines by regex → return only the matching paths + counts, not the raw lines.
- Retry flaky commands: for (let i = 0; i < 3; i++) { const out = await agent.shell.exec(cmd); if (/OK/.test(out)) break; await agent.sleep(1000) }.
- Big output → file: const rows = …large…; await agent.workspace.write('/abs/path/out.json', JSON.stringify(rows)); return { file: 'out.json', count: rows.length }.
- Anti-patterns: returning raw dumps (context bloat), sleeping in tight loops instead of background+logs, and silent catch — let errors surface, the tool result shows them.`

const RECIPES_BODY = `## agent.recipes (lookup)

常见编排的「填参」形态——不用自己写循环，返回值自带逐文件成败（部分失败不中断整批）：

- batchReplace({ dir?, include?, from, to, maxFiles? }) → { scanned, total, changed: [{ path, replacements }], failed: [{ path, error }], truncated } —— 工作区批量精确串替换；from 必填，include 是文件名 glob。
- readAll(paths | { dir?, include?, maxFiles? }) → { files: [{ path, text }], errors: [{ path, error }], truncated } —— 并行批量读；读不到的文件进 errors，整批照常返回。
- pollUntil({ command, cwd?, pattern, intervalMs?, timeoutMs?, name? }) → { matched, pid, logs, killed? } —— 后台跑命令、按 intervalMs（默认 2s）轮询日志直到 pattern（RegExp 或串）出现；超时 kill 进程并如实回 matched:false。
- 帽：单次最多 200 个文件（maxFiles 缺省 50）；路径监狱与审计同 workspace/shell 通道。
- 三个配方底层就是 agent.workspace / agent.shell 的常规调用——想手工组合同样形状时，patterns 手册里有原始循环写法。`

const DOCUMENTS: ScriptDocument[] = [
  { name: 'overview', title: 'Sandbox overview', mode: 'included', body: OVERVIEW_BODY },
  { name: 'safety', title: 'Safety boundaries', mode: 'included', body: SAFETY_BODY },
  { name: 'workspace', title: 'agent.workspace', mode: 'lookup', body: WORKSPACE_BODY },
  { name: 'shell', title: 'agent.shell', mode: 'lookup', body: SHELL_BODY },
  { name: 'git', title: 'agent.git', mode: 'lookup', body: GIT_BODY },
  { name: 'http', title: 'agent.http', mode: 'lookup', body: HTTP_BODY },
  { name: 'mcp', title: 'agent.mcp', mode: 'lookup', body: MCP_BODY },
  { name: 'patterns', title: 'Script patterns', mode: 'lookup', body: PATTERNS_BODY },
  { name: 'recipes', title: 'agent.recipes', mode: 'lookup', body: RECIPES_BODY },
]

/** documentation() output: included docs + lookup catalog. The browser domain
 *  documents itself at agent.browsers.documentation — noted in the tail. */
export function documentationText(): string {
  const included = DOCUMENTS.filter((d) => d.mode === 'included')
  const lookups = DOCUMENTS.filter((d) => d.mode === 'lookup')
  return [
    'Script runtime — facade domains: agent.workspace / agent.shell / agent.git / agent.http / agent.mcp / agent.browsers / agent.recipes / agent.sleep（签名速查：agent.help）',
    '',
    ...included.map((d) => d.body),
    '',
    `Lookup documents (agent.documentation.get('<name>')): ${lookups.map((d) => d.name).join(', ')}`,
    'Browser domain: await agent.browsers.documentation()（浏览器侧的完整手册与协议在那里）.',
  ].join('\n')
}

export function listScriptDocuments(): Array<{ name: string; mode: string; title: string }> {
  return DOCUMENTS.map(({ name, mode, title }) => ({ name, mode, title }))
}

export function getScriptDocument(name: string): string | null {
  return DOCUMENTS.find((d) => d.name === name)?.body ?? null
}
