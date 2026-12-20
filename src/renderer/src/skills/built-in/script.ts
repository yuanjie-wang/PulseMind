/**
 * The script skill — the ADVANCED manual for the `script` tool (PLAN-code-mode).
 * The tool stays always-on and (since 2026-11-29, 刀2) its `instructions` carry
 * a self-sufficient facade cheatsheet, so the first script call needs no
 * pick_skill round: this skill is the deeper layer (background polling, retry
 * patterns, browser domain, safety details) and is loaded on demand. One copy
 * on disk, re-read on every pick. The prompt must NOT end with a newline
 * (builtin seed round-trip).
 */
export const SCRIPT_SKILL_PROMPT = `## script tool — orchestrate the agent's tools as ONE JavaScript program

把多步工具循环打包成一段 JS：串行依赖用 await 链起来，独立调用用 Promise.all 并行，过滤/提取/分支/重试都是普通 JavaScript。**中间数据留在你的变量里**——海量日志、无关中间输出在脚本内被消化，只有 return 的精简结果（和 console）进入对话上下文。适用：批量文件处理、多命令编排、搜索后过滤、读→算→写流水线。不适用：单次小操作（直接用 read/write/exec 更省）、需要用户中途拍板的流程。

## Bootstrap（核心 facade 已在工具协议里；拿不准或要用高级形态时）

- **空 code** 返回沙盒的活能力清单（从真实 facade 实例派生，方法名永不会漂移）——比这份手册更权威。
- \`await agent.documentation()\`：included 手册（概览+安全）；\`agent.documentation.get('workspace'|'shell'|'git'|'mcp'|'patterns'|'recipes')\` 按需取分域手册。
- \`agent.help('workspace.write')\`：单方法签名+一行示例（help('workspace') 看一域，help() 全列）——拿不准就查它，别猜。
- 未知成员不会给你裸 TypeError——报错会列出该对象实际有什么。读菜单，不要猜第二遍。

## Facade 速查

**agent.workspace**（同 write/edit 工具的路径监狱与审计；写入自动进本会话改动清单）
- \`read(path)\` → 文本；不存在/被拒则 throw（try/catch 可当探测用）。
- \`write(path, content, { append? }?)\` → { path, kind: 'created'|'modified' }。
- \`edit(path, oldStr, newStr, { multi? }?)\` → { path, replacements }（精确串替换）。
- \`listDir(dir?)\` → [{ name, path, isDir }]（一层；缺省工作区根）。
- \`stat(path)\` → { size, mtime, isDirectory, … } | null。
- \`searchContent(query, { dir?, caseSensitive?, maxResults? })\` → { lines: ['path:line:text', …], truncated }（固定串 rg，帽 200；失败抛 Error）。

**agent.shell**（同 exec 的持久 shell 与审计）
- \`exec(command, { cwd?, timeoutMs? })\` → 输出串。**文件写入重定向（>/>>/heredoc/tee）会被拒**——写文件走 agent.workspace.write。
- \`background(command, { cwd?, name? })\` → { pid, processId }（立即返回）；\`logs(pid)\` / \`kill(pid)\` / \`list()\`。

**agent.git**：\`status(cwd?)\` / \`diff(cwd?, { files?, staged?, statOnly? })\` / \`log(cwd?, n?)\` / \`commit(message, cwd?, files?)\` / \`restore(files, cwd?)\`。缺省 cwd = 本会话工作区。

**agent.browsers**：浏览器域全部能力（开页/快照/定位器/截图/evaluate），手册在 \`await agent.browsers.documentation()\`。

**agent.mcp**（已连接的 MCP 服务器；直连主进程，不经渲染端）
- \`listServers()\` → [{ id, name, status, requireApproval, tools: [{ name, description }] }]——只有 status === 'connected' 的可调。
- \`call(serverId, toolName, args?)\` → 服务器原样返回的结果（通常 { content: [{ type: 'text', text }] }）；未知服务器/未连接/工具报错/结果超 10MB 都会 throw。args 就是该工具 schema 描述的 JSON 对象。

**agent.sleep(ms)**：单次 ≤30s。没有 setTimeout/setInterval——轮询长任务用 background + sleep + logs 循环。

**agent.recipes**（常用编排的填参形态；逐文件失败不中断整批，成败在返回值里）
- \`batchReplace({ dir?, include?, from, to, maxFiles? })\` → { scanned, total, changed: [{path, replacements}], failed, truncated }——工作区批量精确串替换。
- \`readAll(paths | { dir?, include?, maxFiles? })\` → { files: [{path, text}], errors, truncated }——并行批量读，读不到的进 errors。
- \`pollUntil({ command, cwd?, pattern, intervalMs?, timeoutMs? })\` → { matched, pid, logs, killed? }——后台跑命令轮询日志到 pattern 出现，超时 kill。

## 模式（脚本的价值就在这里）

- 批量转换：\`const files = (await agent.workspace.listDir(dir)).filter(e => !e.isDir && e.name.endsWith('.md')); for (const f of files) { const t = await agent.workspace.read(f.path); await agent.workspace.write(f.path, t.replaceAll(old, nu)) }\` —— 三次工具调用跑完整个批次，中间文本零入上下文。
- 并行取数：\`const [a, b] = await Promise.all([agent.workspace.read(p1), agent.workspace.read(p2)])\`。
- 蒸馏后再 return：searchContent 的行先按正则过滤、计数、挑出路径——**不要把原始行原样 return**。
- 大输出落盘：结果写文件，return { file: 路径, count }；模型后续用 read 分页取。
- 长任务：\`const { pid } = await agent.shell.background('npm test', { cwd }); for (;;) { await agent.sleep(2000); const t = await agent.shell.logs(pid); if (t && /(passed|failed|error)/i.test(t)) break }\`。
- 重试：\`for (let i = 0; i < 3; i++) { const out = await agent.shell.exec(cmd, { cwd }); if (/OK/.test(out)) break; await agent.sleep(1000) }\`。

## 安全与授权（先知道，别设计撞墙）

- 整个脚本按 exec 档过一次授权：always-ask 档下用户会先看到一张「运行脚本」卡，自主模式直接跑。**脚本内部不会再有审批**——包括 MCP 调用（agent.mcp）：配置了 requireApproval 的服务器也不会在脚本里逐调用弹卡，只会在那张整脚本卡上列出名字（「本会话总是允许脚本」同样覆盖它们）。别把「先问用户」的流程写进脚本，那类步骤留在脚本外。
- 路径监狱照常：工作区外的写会被拒；读在 deny-roots（~/.ssh、~/.pulsemind 等）之外随处可读。浏览器域 http/https 白名单照常。
- 返回值序列化为 JSON（裸字符串保持裸串）并截断在 ~256KB；结果预算与其它工具相同（超长会截尾）——蒸馏是你的职责。
- console.log 会进结果（前 20 行），调试用；正式 return 前别留噪声。`
