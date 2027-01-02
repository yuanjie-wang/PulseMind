// ── Script facade 签名表 + agent.help（PLAN-code-mode 首用成功率刀）──
// 模型不用 script 的第一大病根是「盲写失败一次就永久回避」：facade 签名记不
// 全 → 第一段脚本 TypeError → 下回合退回原子工具。本模块把签名做成**按需**
// 的一跳：`agent.help('workspace.write')` 直接给签名 + 一行示例，不用翻整份
// 手册（documentation 是分域长文，help 是单方法短条目）。
//
// 反漂移与 member-guard 同一条宪法：**表必须跟对象走，不能手抄漂移**。
// tests/script-facade.test.ts 的漂移钉 walk 真实 facade 实例，断言每个可达
// 方法路径都在这张表里——facade 加方法不进表即红。browsers/playwright 不进
// 表（成员多且自有手册 agent.browsers.documentation()），漂移钉同样跳过。
//
// teachTypeError：facade 的 telemetry 包装在 TypeError（实参形状错——「盲写」
// 最常见的死法）上把签名贴进报错，模型第一次写错就能看到正确写法。只动
// TypeError：逻辑失败（文件缺失/写入被拒等 Error）的原始报错更有价值，不盖。

export interface ScriptSignature {
  /** 一行签名，以 `(` 开头——展示侧统一拼 `agent.${key}${sig}`，方法名不重写
   *  两遍（拼错即漂移钉当场红）。 */
  sig: string
  /** 一行示例。有它，模型的下一段代码是从「抄」不是从「猜」来的。 */
  example?: string
}

/** 键 = facade 路径（不带 `agent.` 前缀）。browsers/playwright 刻意缺席（见头注）。 */
export const SCRIPT_SIGNATURES: Record<string, ScriptSignature> = {
  'workspace.read': {
    sig: '(path) → 文本（不存在/被拒 throw——try/catch 可当探测用）',
    example: "const t = await agent.workspace.read('src/a.ts')",
  },
  'workspace.write': {
    sig: "(path, content, { append? }?) → { path, kind: 'created'|'modified' }（写入进本会话改动清单）",
    example: "await agent.workspace.write('out/notes.md', '# 标题\\n', { append: true })",
  },
  'workspace.edit': {
    sig: '(path, oldStr, newStr, { multi? }?) → { path, replacements }（multi=true 替换全部出现）',
    example: "await agent.workspace.edit('src/a.ts', 'fetch(', 'await fetch(')",
  },
  'workspace.listDir': {
    sig: '(dir?) → [{ name, path, isDir }]（一层；缺省本会话工作区根）',
    example: "for (const e of await agent.workspace.listDir('src')) { … }",
  },
  'workspace.stat': {
    sig: '(path) → { size, birthtime, mtime, isDirectory } | null',
    example: "const st = await agent.workspace.stat('big.json'); if (st && st.size > 1e6) …",
  },
  'workspace.searchContent': {
    sig: "(query, { dir?, caseSensitive?, maxResults?, regex?, include?, exclude?, context?, outputMode? }) → { lines: ['path:line:text', …], truncated }（固定串 rg，帽 200；出错抛 Error）",
    example: "const { lines } = await agent.workspace.searchContent('TODO', { include: ['*.ts'] })",
  },
  'workspace.findFiles': {
    sig: '({ dir?, pattern?, maxDepth?, type?, maxResults? }) → { paths, truncated }（basename glob 大小写不敏感）',
    example: "const { paths } = await agent.workspace.findFiles({ pattern: '*.spec.ts' })",
  },
  'shell.exec': {
    sig: '(command, { cwd?, timeoutMs? }) → stdout+stderr（文件写入重定向被拒——写文件走 workspace.write）',
    example: "const out = await agent.shell.exec('npm test', { cwd: '/ws' })",
  },
  'shell.background': {
    sig: '(command, { cwd?, name?, timeoutMs? }) → { pid, processId }（立即返回；长任务用它，别用 exec 硬等；timeoutMs 为可选墙钟上限）',
    example: "const { pid } = await agent.shell.background('npm run build', { timeoutMs: 600000 })",
  },
  'shell.logs': {
    sig: '(pid, tailBytes?) → 最近输出 | null（配 sleep 轮询：见 recipes.pollUntil）',
    example: 'const t = await agent.shell.logs(pid)',
  },
  'shell.kill': {
    sig: '(pid) → boolean',
    example: 'await agent.shell.kill(pid)',
  },
  'shell.list': {
    sig: '() → 本会话的后台任务 [{ pid, command?, startedAt? }]',
    example: 'for (const t of await agent.shell.list()) { … }',
  },
  'git.status': {
    sig: '(cwd?) → { isRepo, branch, ahead, behind, staged, unstaged, untracked, conflict }',
    example: "const s = await agent.git.status(); if (!s.isRepo) return 'not a repo'",
  },
  'git.diff': {
    sig: '(cwd?, { files?, staged?, statOnly? }?) → diff（statOnly=true 先做便宜的全景）',
    example: 'await agent.git.diff(undefined, { statOnly: true })',
  },
  'git.log': {
    sig: '(cwd?, n?) → 提交列表（最新在前）',
    example: 'const commits = await agent.git.log(undefined, 10)',
  },
  'git.commit': {
    sig: '(message, cwd?, files?) → 暂存并提交',
    example: "await agent.git.commit('fix: …', undefined, ['src/a.ts'])",
  },
  'git.restore': {
    sig: '(files, cwd?) → 丢弃改动',
    example: "await agent.git.restore(['src/a.ts'])",
  },
  'git.worktreeList': {
    sig: '(cwd?) → [{ path, branch, detached, dirty, ahead, behind }]（ahead=0 即已合并可清理）',
    example: 'const wts = await agent.git.worktreeList()',
  },
  'git.worktreeAdd': {
    sig: "(branch, cwd?, baseRef?, path?) → { path, branch }（新分支；省略 path 落在默认基目录 <repo>.worktrees/<slug>，显式 path 须在该基目录内；写/提交直接用返回的 path）",
    example: "const wt = await agent.git.worktreeAdd('feat/exp'); await agent.workspace.write(`${wt.path}/notes.md`, '…')",
  },
  'http.fetch': {
    sig: "(url, { method?, headers?, body?, timeoutMs? }?) → 响应正文文本（与 webfetch 同通道：SSRF 校验、30s 默认超时、50MB 帽；失败 throw）",
    example: "const text = await agent.http.fetch('https://example.com/api.json'); return JSON.parse(text).items.slice(0, 5)",
  },
  'mcp.listServers': {
    sig: "() → [{ id, name, status, requireApproval, tools: [{ name, description }] }]（只有 status === 'connected' 可调）",
    example: 'const servers = await agent.mcp.listServers()',
  },
  'mcp.call': {
    sig: '(serverId, toolName, args?) → 服务器原样结果（args 即该工具 schema 描述的 JSON；失败 throw）',
    example: "await agent.mcp.call('s1', 'search', { q: 'x' })",
  },
  sleep: {
    sig: '(ms) → Promise<void>（单次 ≤30s；沙盒没有 setTimeout/setInterval）',
    example: 'await agent.sleep(2000)',
  },
  documentation: {
    sig: "() → included 手册（概览+安全）；成员：list() / .get(name) 分级取",
    example: "await agent.documentation.get('recipes')",
  },
  'documentation.list': {
    sig: '() → [{ name, mode, title }]',
    example: 'const docs = await agent.documentation.list()',
  },
  'documentation.get': {
    sig: "(name) → 该域手册全文（'workspace'|'shell'|'git'|'http'|'mcp'|'patterns'|'recipes'）",
    example: "await agent.documentation.get('shell')",
  },
  help: {
    sig: "(path?) → 签名+示例（'workspace' 看一域，'workspace.write' 看一法，无参看全部条目）",
    example: "await agent.help('shell.background')",
  },
  'recipes.batchReplace': {
    sig: '({ dir?, include?, from, to, maxFiles? }) → { scanned, total, changed: [{ path, replacements }], failed: [{ path, error }], truncated }——工作区批量替换，逐文件失败不中断整批',
    example: "const r = await agent.recipes.batchReplace({ include: '*.md', from: 'http://', to: 'https://' })",
  },
  'recipes.readAll': {
    sig: '(paths | { dir?, include?, maxFiles? }) → { files: [{ path, text }], errors: [{ path, error }], truncated }——并行批量读，坏文件进 errors 不中断整批',
    example: "const { files } = await agent.recipes.readAll(['a.ts', 'b.ts'])",
  },
  'recipes.pollUntil': {
    sig: '({ command, cwd?, pattern, intervalMs?, timeoutMs?, name? }) → { matched, pid, logs, killed? }——后台跑命令轮询日志到 pattern 出现；超时 kill 并如实报 matched:false',
    example: "const r = await agent.recipes.pollUntil({ command: 'npm test', pattern: /passed|failed/i, timeoutMs: 60000 })",
  },
}

const TOP_LEVEL = Array.from(
  new Set(Object.keys(SCRIPT_SIGNATURES).map((k) => (k.includes('.') ? k.split('.')[0] : k))),
)

function entryLines(key: string): string {
  const e = SCRIPT_SIGNATURES[key]
  const lines = [`agent.${key}${e.sig}`]
  if (e.example) lines.push(`  例: ${e.example}`)
  return lines.join('\n')
}

/** `agent.help()` 的正文。path 三态：无参=全部条目；'域'=该域；'域.方法'=单条。
 *  未知条目回可用清单（与 member-guard 同一哲学：报错给菜单，不给裸错）。 */
export function helpText(path?: string): string {
  const keys = Object.keys(SCRIPT_SIGNATURES)
  if (!path) {
    return [
      '## agent.help — facade 签名速查',
      '',
      `用法：help('域') 看一域、help('域.方法') 看一法的签名+示例。可用域：${TOP_LEVEL.join(' / ')}。`,
      'browsers / playwright 不在此表（手册：await agent.browsers.documentation()）。',
      '',
      ...keys.map(entryLines),
    ].join('\n')
  }
  if (SCRIPT_SIGNATURES[path]) return entryLines(path)
  const domainKeys = keys.filter((k) => k === path || k.startsWith(`${path}.`))
  if (domainKeys.length > 0) return domainKeys.map(entryLines).join('\n')
  return `未知条目：agent.${path}。可用域：${TOP_LEVEL.join(' / ')}（browsers / playwright 见 agent.browsers.documentation()）；help() 列全部条目。`
}

/** TypeError（实参形状错）→ 把正确签名贴进报错。key 接受 telemetry 侧的
 *  全径（'agent.workspace.write'）或裸键（'workspace.write'）。找不到条目就
 *  原样返回——泛化改写会盖掉原始报错里真正有价值的上下文。 */
export function teachTypeError(err: TypeError, key: string): TypeError {
  const k = key.replace(/^agent\./, '')
  const entry = SCRIPT_SIGNATURES[k]
  if (!entry) return err
  err.message = `${err.message}\n[签名] agent.${k}${entry.sig}${entry.example ? `\n[例] ${entry.example}` : ''}`
  return err
}
