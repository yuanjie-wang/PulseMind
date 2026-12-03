import { shEscape, shSingleQuote, psEscape } from './agent-utils'
import { READ_DEFAULT_LINE_LIMIT, READ_MAX_LINE_LIMIT } from './engine/engine-constants'

/** search/find 的 search_dir 缺省与相对解析（audit 2026-10-10 #5）：执行器
 *  的 shell 以 $HOME 兜底 cwd，search_dir 省略时曾等于全 home 扫描。缺省回
 *  会话 workspace；相对路径挂 workspace（与主进程 file-ops resolvePath 同一
 *  坐标系）；绝对路径与 ~ 原样（~ 由下方各命令构造器的 $HOME 前缀展开）。
 *  只在真正执行 search/find 的执行器调用——审批/白名单侧的命令重建永远见不
 *  到 read 档工具，不需要同一默认值。 */
export function withDefaultSearchDir(
  input: Record<string, unknown>,
  workspaceDir?: string,
): Record<string, unknown> {
  const raw = String(input.search_dir || '').trim()
  if (!raw || raw === '.') {
    return workspaceDir ? { ...input, search_dir: workspaceDir } : input
  }
  if (/^[/\\]|[A-Za-z]:[/\\]/.test(raw) || raw.startsWith('~')) return input
  const sep = workspaceDir?.includes('\\') ? '\\' : '/'
  return workspaceDir ? { ...input, search_dir: workspaceDir + sep + raw } : input
}

/**
 * The code-level half of the exec manual's first rule (2026-10-27): 「never
 * create or modify files with shell redirection or heredoc」 used to live
 * only in prose, so the ONE bypass of write/edit's preview, workspace
 * isolation and version snapshot was a suggestion. Now the model-authored
 * `command` is scanned BEFORE it reaches a shell — at the two dispatch sites
 * (execSkillCommand's fallback for auto-run calls, approveTool's shell
 * default for released calls) — and a trip rejects the call with recovery
 * text instead of executing. Same fail-closed shape as find's extra_args
 * gate: the detector may only ever say no, never rewrite.
 *
 * Quote-aware (a `>` inside `'…'`/`"…'` is data — `git log --format"%h > %s"`,
 * `echo "a > b"`), and it skips bash's `[[ ]]` / `(( ))` contexts where `>`/
 * `<` are COMPARISON operators, not redirects. Exempt targets keep the
 * legitimate silencing idioms working: `2>&1`/`>&2` fd duplication and
 * `> /dev/null` / `> NUL` / `> $null`. `tee` and the PowerShell file-writing
 * cmdlets are redirection by another name and trip as well. Returns a short
 * TRIP NAME for the rejection message (static, no user bytes — the call site
 * interpolates it into a fixed sentence), or null when the command is clean.
 */
export function detectShellFileWrite(command: string): string | null {
  let inSingle = false
  let inDouble = false
  // Depth of bash [[ ]] / (( )) — comparison/arithmetic contexts where > and
  // < are operators. () tracking doubles for $( ) subshells: a redirect inside
  // one is fail-closed noise at worst.
  let groupDepth = 0
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (inSingle) { if (c === "'") inSingle = false; continue }
    if (inDouble) {
      if (c === '\\') { i++; continue }
      if (c === '"') inDouble = false
      continue
    }
    if (c === "'") { inSingle = true; continue }
    if (c === '"') { inDouble = true; continue }
    if (c === '\\' && i + 1 < command.length) { i++; continue }
    if ((c === '[' && command[i + 1] === '[') || (c === '(' && command[i + 1] === '(')) { groupDepth++; i++; continue }
    if ((c === ']' && command[i + 1] === ']') || (c === ')' && command[i + 1] === ')')) { if (groupDepth > 0) groupDepth--; i++; continue }
    if (groupDepth > 0) continue
    if (c === '<' && command[i + 1] === '<') return 'a heredoc (<<)'
    if (c === '&') {
      if (command[i + 1] === '>') return '&> (both-streams redirect)'
      continue
    }
    if (c === '>') {
      const isAppend = command[i + 1] === '>'
      let j = isAppend ? i + 2 : i + 1
      while (j < command.length && /\s/.test(command[j])) j++
      // fd duplication (2>&1, >&2) names no file — the legitimate idiom
      if (command[j] === '&' && /\d/.test(command[j + 1] ?? '')) { i = j; continue }
      const target = command.slice(j).match(/^[^\s|;&)]+/)?.[0] ?? ''
      // the null devices keep silencing idioms working
      if (/^(\/dev\/null|nul|\$null|null)$/i.test(target)) { i = j; continue }
      return isAppend ? '>> (append redirect)' : '> (redirect)'
    }
  }
  // Word-level family: redirection by another name. `tee` after a pipe, and
  // the PowerShell cmdlets — the Windows notes teach that shell, so its
  // writers are gated symmetrically. Word-boundary guarded so `annotate`/`Set-ContentX` never trip.
  if (/(^|[\s|;(])tee(\s|$)/.test(command)) return 'tee'
  if (/(^|[\s|;(])(out-file|set-content|add-content)\b/i.test(command)) return 'Out-File / Set-Content / Add-Content'
  return null
}

/** The rejection text shared by both dispatch sites. The trip name is static
 *  detector output (never user bytes), so the sentence needs no escaping. */
export function shellFileWriteRejection(trip: string): string {
  return `Error: command rejected — it writes files through shell ${trip}. Files are created and modified only with the write/edit tools (preview, workspace isolation, version snapshots); exec runs against files that already exist. To keep a command's output, read it from this tool result instead of redirecting it to a file.`
}

export type SearchOutputMode = 'content' | 'files_with_matches' | 'count'
export const SEARCH_CONTEXT_MAX = 5

// search/find 的命令臂已随 2026-11-29 的去 shell 化退役：agent 执行器直连
// svcSearchWorkspace（固定 argv）与 svcFindFiles（纯 Node walk），本构建器
// 不再为它们拼 shell 串。SEARCH_CONTEXT_MAX 仍由执行器消费（schema 的
// context 0-5 钳制）；withDefaultSearchDir 的 workspace 坐标语义原样。

// ripgrepPath 参数已随 2026-11-29 的 search 臂退役（只剩签名兼容——调用方
// 仍按四参传入），下划线前缀是「此处刻意不用」的标记。
export function buildCommandFromSkillInput(toolName: string, input: Record<string, unknown>, platform: string, _ripgrepPath?: string | null): string {  const isWin = platform === 'win32' || (
    !platform && typeof navigator !== 'undefined' && /Windows|Win64/i.test(navigator.userAgent)
  )
  switch (toolName) {
    case 'read': {
      // 文本路径已随 2026-11-29 的去 shell 化退役（svcReadFilePage 直读，一次
      // 流式扫描顶掉 tail|head + wc -l 双 spawn）。构建器只剩 binary:true 的
      // 十六进制转储臂（documented scope cut）；文本请求落到这里是接线错误，
      // 返回一条诚实失败而不是一条看似能跑的 tail 命令。
      if (input.binary !== true) {
        return 'echo "Error: read text path is native (readFilePage) — the command builder only serves binary:true hex dumps"; exit 1'
      }
      const filePath = String(input.file_path || '')
      // Floor at 1 (2026-10-24 harness review): a negative offset/limit passed
      // straight through — `head -n -5` is "all but the last 5 lines" on GNU
      // and a hard error on BSD/macOS, `tail -n +-3` likewise. The floor stays 1.
      const offset = Math.max(1, Number(input.offset) || 1)
      // Page bounds are engine-constants' (2026-10-29): this command and the
      // executor used to clamp the same page with DIFFERENT numbers (500 vs
      // 1000) while the metadata header reported the REQUESTED limit — a
      // `limit:1000` read delivered 500 lines under a "lines 1-1000" header,
      // so the model resumed at 1001 and 501-1000 vanished silently.
      const limit = Math.max(1, Math.min(Number(input.limit) || READ_DEFAULT_LINE_LIMIT, READ_MAX_LINE_LIMIT))
      // ~ 路径在引号里不展开（audit 2026-10-10 #6）。Windows 的单引号内一切
      // 字面，$env:USERPROFILE 拼进 '…' 曾永远读不到（full_20261011 M2-P1-3）
      // ——变量必须在引号外：Join-Path 展开变量、路径本体仍单引号免注入。
      const hasTilde = filePath.startsWith('~')
      if (isWin) {
        const psPath = hasTilde
          ? `(Join-Path $env:USERPROFILE '${psEscape(filePath.slice(1))}')`
          : `'${psEscape(filePath)}'`
        return `Format-Hex -Path ${psPath} | Select-Object -Skip ($(${offset}) - 1) -First ${limit} | Out-String -Width 4096`
      }
      const escapedPath = hasTilde ? '$HOME' + shEscape(filePath.slice(1)) : shEscape(filePath)
      // xxd ships with vim (present on macOS, often ABSENT on slim
      // Linux/AppImage targets) — fall back to POSIX-baseline od for the hex
      // dump instead of failing the whole read arm there.
      return `(command -v xxd >/dev/null 2>&1 && xxd "${escapedPath}" || od -A x -t x1z "${escapedPath}") | tail -n +${offset} | head -n ${limit}`
    }
    case 'write':
      return '(IPC write — not executed via shell)'
    case 'edit':
      return 'echo "Edit tool is handled via IPC; this path should not execute."'
    case 'list_dir': {
      // 原生列举已接管（2026-12-01，svcListDirectory + host.listDirectory）：
      // 旧 `ls -la | tail | head`（Windows 每次冷起 PowerShell）退役。落到这里
      // 是接线错误，返回诚实失败而不是一条看似能跑的命令。
      return 'echo "Error: list_dir is native (listDirectory) — the command builder no longer serves it"; exit 1'
    }
    case 'ask_user': {
      const prompt = String(input.prompt || 'Ask the user')
      const choices = String(input.choices || '')
      const choiceList = choices ? choices.split(',').map((c) => c.trim()).filter(Boolean) : []

      if (isWin) {
        if (choiceList.length > 0) {
          const items = choiceList.map(c => `'${psEscape(c)}'`).join(', ')
          return `${items} | Out-GridView -Title '${psEscape(prompt)}' -OutputMode Single | Out-String`
        }
        return `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.Interaction]::InputBox('${psEscape(prompt)}', 'PulseMind')`
      }

      if (platform === 'linux') {
        if (choiceList.length > 0) {
          const items = choiceList.map(c => shSingleQuote(c)).join(' ')
          return `zenity --list --title=${shSingleQuote(prompt)} --column='' ${items} --print-column=1 2>/dev/null || kdialog --menu ${shSingleQuote(prompt)} ${items} 2>/dev/null || echo "CANCELLED"`
        }
        return `zenity --entry --title=${shSingleQuote(prompt)} --text=${shSingleQuote(prompt)} 2>/dev/null || kdialog --inputbox ${shSingleQuote(prompt)} '' 2>/dev/null || echo "CANCELLED"`
      }

      // macOS (default)
      if (choiceList.length > 0) {
        // AppleScript string escaping (backslash FIRST, then quote) — the same
        // layer the single-select arm below uses. The old shape shEscape'd the
        // prompt (a SHELL layer: `\$` is a syntax error inside AppleScript
        // "…", so any $-bearing prompt failed the whole dialog) and left items
        // with raw backslashes un-escaped (a Windows path string failed too).
        const asEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
        const multiFlag = input.multi === true ? ' with multiple selections allowed' : ''
        const items = choiceList.map(c => `"${asEscape(c)}"`).join(', ')
        return `osascript << 'OSAEOF'\nset theChoices to {${items}}\nset theSelection to choose from list theChoices with prompt "${asEscape(prompt)}"${multiFlag}\nif theSelection is false then\n  return "CANCELLED"\nelse\n  set AppleScript's text item delimiters to ", "\n  return theSelection as text\nend if\nOSAEOF`
      }
      // The -e payload rides a SINGLE-quoted shell arg, so a raw ' in the prompt
      // closed it — same injection class as the '…' contexts above (found while
      // fixing review_20261005 P1-02). Escape for the AppleScript "…" string
      // first, then hand the whole payload to shSingleQuote.
      const dialogScript = `display dialog "${prompt.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" default answer ""`
      return `osascript -e ${shSingleQuote(dialogScript)} -e 'text returned of result'`
    }
    case 'exec': {
      const command = String(input.command || '')
      const cwd = String(input.cwd || '')
      if (input.sudo === true) {
        if (isWin) {
          const escapedCmd = command.replace(/'/g, "''")
          return `Start-Process -Verb RunAs -Wait -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-Command','${escapedCmd}'`
        }
        if (platform === 'darwin') {
          // cwd rides POSIX '…' (review_20261007 高1: the old "\\'" was NOT an
          // escape inside single quotes — one raw ' in cwd closed the wrap and
          // the rest executed with administrator privileges). shSingleQuote's
          // '\'' dance survives the AppleScript layer below: its \' is doubled
          // to \\' by the escape pass and do shell script un-doubles it before
          // handing the string to /bin/sh.
          const fullCmd = cwd ? `cd ${shSingleQuote(cwd)} && ${command}` : command
          const escaped = fullCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
          return `osascript << 'OSAEOF'\ndo shell script "${escaped}" with administrator privileges\nOSAEOF`
        }
        return `sudo ${command}`
      }
      return command
    }
    default: {
      if (typeof input.command === 'string' && input.command.trim()) return input.command.trim()
      const entries = Object.entries(input).map(([k, v]) => `${k}=${String(v)}`).join(' ')
      // 未知工具名失败退出，不得静默成功（dogfood 2026-11-29 项 3 复跑）：
      // 旧的 `echo "Unrecognized tool: …"` 以 Exit 0 收场——放行路径缺少
      // 分支的 exec_kill 因此变成「已杀死」的假回执，模型与用户都看不出
      // 这次调用根本没执行。整句（含参数）走单引号转义后仍原样进正文，供
      // 诊断；`exit 1` 让两条路径都按失败结算（isError = code !== 0）。
      // PowerShell 5.1 没有 `&&`，用 `;` 分隔。
      const detail = `Unrecognized tool: ${toolName} (${entries})`
      if (isWin) return `Write-Output '${psEscape(detail)}'; exit 1`
      return `echo ${shSingleQuote(detail)}; exit 1`
    }
  }
}
