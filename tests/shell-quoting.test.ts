import { describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shEscape, shSingleQuote } from '../src/renderer/src/agent/agent-utils'
import { buildCommandFromSkillInput, withDefaultSearchDir } from '../src/renderer/src/agent/command-builder'

const ROOT = join(process.cwd())
const readSrc = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

// review_20261005 P1-02/P1-03: shEscape targets "…" contexts and does not
// escape ', yet command-builder interpolated its output inside '…' — one raw '
// closed the quoting and everything after it ran as shell grammar ("user
// approved A, executed B"; the attacker is model output, so approval does not
// help). These tests pin the fix three ways: the quote function itself, the
// built tool commands (a POSIX lexer asserts the payload only ever appears
// INSIDE single quotes), and — where a shell exists — a real /bin/sh
// round-trip, including the negative control showing the old construction
// really did split into two commands.

const PAYLOAD = "a'; touch /tmp/pwned; 'b"
const NEEDLE = 'touch /tmp/pwned'

/** Real POSIX single-quote lexing: inside '…' nothing is special; outside,
 *  `\x` is an escape pair (that is exactly the `'\''` idiom's third char).
 *  Reports every place `needle` occurs and whether all of them were quoted. */
function needleQuoting(cmd: string, needle: string): { occurred: boolean; allInside: boolean } {
  let single = false
  let occurred = false
  let allInside = true
  for (let i = 0; i < cmd.length; i++) {
    if (cmd.startsWith(needle, i)) {
      occurred = true
      if (!single) allInside = false
      i += needle.length - 1
      continue
    }
    const c = cmd[i]
    if (single) {
      if (c === "'") single = false
      continue
    }
    if (c === "'") { single = true; continue }
    if (c === '\\') i++
  }
  return { occurred, allInside }
}

/** Non-vacuity: the lexer flags the PRE-FIX construction — shEscape inside a
 *  manual '…' wrap — as broken, so the assertions below cannot pass vacuously. */
function oldStyle(s: string): string {
  return `'${shEscape(s)}'`
}

describe('shSingleQuote', () => {
  it('quotes plain values identically to the old wrap', () => {
    expect(shSingleQuote('foo')).toBe("'foo'")
    expect(shSingleQuote('*.ts')).toBe("'*.ts'")
  })

  it('closes every raw quote via the apostrophe-escape idiom', () => {
    expect(shSingleQuote("it's")).toBe(`'it'\\''s'`)
    expect(shSingleQuote(PAYLOAD)).toBe(`'a'\\''; touch /tmp/pwned; '\\''b'`)
    // shEscape leaves ' untouched — the exact hole the old code rode through.
    expect(shEscape("it's")).toBe("it's")
  })

  it.runIf(process.platform !== 'win32')('round-trips through a real /bin/sh', () => {
    const out = execFileSync('/bin/sh', ['-c', `printf %s ${shSingleQuote(PAYLOAD)}`], { encoding: 'utf-8' })
    expect(out).toBe(PAYLOAD)
  })

  it.runIf(process.platform !== 'win32')('negative control: the old wrap really splits commands', () => {
    const r = spawnSync('/bin/sh', ['-c', oldStyle("a'; echo INJECTED; 'b")], { encoding: 'utf-8' })
    expect(r.stdout).toContain('INJECTED')
  })
})

describe('buildCommandFromSkillInput: payloads stay inside single quotes', () => {
  // search/find 的命令臂已随 2026-11-29 的去 shell 化退役（见下方「search/find
  // 去壳」组）——它们曾是这组引号钉的主要住户；ask_user 与 exec sudo 仍是活面。

  it('ask_user — linux zenity/kdialog', () => {
    const cmd = buildCommandFromSkillInput('ask_user', { prompt: PAYLOAD, choices: 'a, b' }, 'linux', null)
    expect(needleQuoting(cmd, NEEDLE)).toEqual({ occurred: true, allInside: true })
  })

  it('ask_user — macOS osascript -e (found while fixing P1-02; the prompt rode a single-quoted arg)', () => {
    const cmd = buildCommandFromSkillInput('ask_user', { prompt: PAYLOAD }, 'darwin', null)
    expect(needleQuoting(cmd, NEEDLE)).toEqual({ occurred: true, allInside: true })
    // AppleScript string still well-formed for quotes: the prompt's " is escaped.
    expect(cmd).toContain('display dialog')
  })

  it('negative controls: the old construction fails the lexer', () => {
    expect(needleQuoting(oldStyle(PAYLOAD), NEEDLE)).toEqual({ occurred: true, allInside: false })
    expect(needleQuoting(oldStyle('/tmp/w'), 'x')).toEqual({ occurred: false, allInside: true })
  })
})

// review_20261007 高1: the exec sudo-darwin arm put cwd into '…' via
// replace(/'/g, "\\'") — POSIX single quotes do not honor \', so one raw ' in
// cwd closed the wrap and the rest ran with administrator privileges (real
// /bin/sh PoC in the review). The command is built in two layers: fullCmd is
// sh-quoted, then the whole line is re-escaped for the AppleScript "…" literal
// (\\ → \\\\, " → \"), which `do shell script` un-escapes before handing the
// string to /bin/sh. Lexing therefore happens on the UN-escaped sh-level
// string, not on the heredoc bytes.
describe('buildCommandFromSkillInput: exec sudo darwin — cwd stays one shell word', () => {
  function shLevelOf(built: string): string {
    const m = built.match(/do shell script "([\s\S]*)" with administrator privileges/)
    expect(m).toBeTruthy()
    return m![1].replace(/\\\\/g, '\\').replace(/\\"/g, '"')
  }

  it('cwd payload stays inside single quotes at the sh layer', () => {
    const cmd = buildCommandFromSkillInput('exec', { command: 'echo SAFE_MARKER_ONLY', cwd: `/tmp/a${PAYLOAD}`, sudo: true }, 'darwin', null)
    expect(needleQuoting(shLevelOf(cmd), NEEDLE)).toEqual({ occurred: true, allInside: true })
    expect(cmd).toContain('with administrator privileges')
  })

  it.runIf(process.platform !== 'win32')('cwd injection does not execute (real /bin/sh)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-shq-sudo-'))
    const marker = join(dir, 'pwned')
    // The payload balances itself with a trailing comment: once the early-closed
    // wrap puts `; touch …;` in command position, `#` eats the leftover wrap
    // quote so /bin/sh parses to completion (an unbalanced payload aborts the
    // whole -c string before anything runs).
    const cwd = `${dir}/a'; touch ${marker}; #'`
    const cmd = buildCommandFromSkillInput('exec', { command: `echo SAFE_MARKER_ONLY > ${join(dir, 'out')}`, cwd, sudo: true }, 'darwin', null)
    try {
      const r = spawnSync('/bin/sh', ['-c', shLevelOf(cmd)], { encoding: 'utf-8' })
      // The whole payload is one word: cd fails (no such dir), && short-circuits,
      // and the smuggled touch never reaches command position.
      expect(existsSync(marker)).toBe(false)
      expect(r.stderr).not.toContain('command not found')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('negative control: the old backslash-quote build really executes the smuggled command', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pm-shq-sudo-old-'))
    const marker = join(dir, 'pwned')
    const cwd = `${dir}/a'; touch ${marker}; #'`
    // The pre-fix construction, reduced to the sh level it ran at: the \'
    // "escape" is a literal backslash inside single quotes, so the raw '
    // still closes the wrap and the rest becomes shell grammar.
    const oldFullCmd = `cd '${cwd.replace(/'/g, "\\'")}' && echo SAFE`
    try {
      spawnSync('/bin/sh', ['-c', oldFullCmd], { encoding: 'utf-8' })
      expect(existsSync(marker)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── search/find/list_dir 去 shell 化（2026-11-29 / 2026-12-01）──────────
// 旧的 shell 引号钉（search rg/grep 双臂、find type/extra_args 注入家族、
// getLineCount 的 wc 引号、list_dir 的 ls -la 臂）随执行器换道一并退役：参数
// 现在是 spawn 的 argv 元素或纯 Node walk 的输入，不再经过任何 shell 串。
// 下面几条钉住「退役不得回潮」与新通道的结构性安全。
describe('search/find/list_dir 去壳：构建器不再为它们拼命令', () => {
  it('构建器不再有 search/find 命令臂，read 文本臂收窄为 binary-only', () => {
    const src = readSrc('src/renderer/src/agent/command-builder.ts')
    expect(src).not.toMatch(/case 'search'/)
    expect(src).not.toMatch(/case 'find'/)
    expect(src).not.toContain('FORBIDDEN_FIND_PREFIXES')
    // 文本请求落到构建器是接线错误：诚实失败，不是一条看似能跑的 tail 命令
    const text = buildCommandFromSkillInput('read', { file_path: '/tmp/a.txt' }, 'darwin', null)
    expect(text).toContain('read text path is native')
    // binary:true 的十六进制臂仍在（xxd/od 回落，$HOME 引号外展开）
    const hex = buildCommandFromSkillInput('read', { file_path: '~/.pulsemind/mem.md', binary: true }, 'darwin', null)
    expect(hex).toContain(`xxd "$HOME`)
  })

  it('list_dir 落到构建器是接错线——返回诚实失败而不是 shell 命令', () => {
    for (const platform of ['darwin', 'win32']) {
      const cmd = buildCommandFromSkillInput('list_dir', { dir_path: '/tmp' }, platform, null)
      expect(cmd).toContain('list_dir is native')
    }
  })

  it('search/find/list_dir 执行器不再调用命令构建器与 shell（去壳负扫）', () => {
    const exec = readSrc('src/renderer/src/agent/tool-executors.ts')
    // 各自的臂在 execReadOnlyTools 里直连 host 服务；execCommandSync 的残留
    // 调用点只剩 read 的 binary 臂（list_dir 的 shell 臂已于 2026-12-01 退役）。
    expect(exec).toContain('getHost().searchWorkspace(')
    expect(exec).toContain('getHost().findFiles(')
    expect(exec).toContain('getHost().readFilePage(')
    expect(exec).toContain('getHost().listDirectory(')
    expect(exec).not.toContain("buildCommandFromSkillInput('search'")
    expect(exec).not.toContain("buildCommandFromSkillInput('find'")
    expect(exec).not.toContain("buildCommandFromSkillInput('list_dir'")
    expect(exec.match(/execCommandSync\(/g)?.length).toBe(1)
  })

  it('svcSearchWorkspace 是固定 argv 的 spawn：查询与 glob 永远是数据', () => {
    const svc = readSrc('src/main/services/file-ops.ts')
    // 参数走 spawn 的 argv 数组（child = spawn(rg, args, …)），没有 shell 串拼接
    expect(svc).toMatch(/spawn\(rg,\s*args/)
    expect(svc).toContain("'--',")
    // query 以单个 argv 元素收尾进 rg（“--” 之后），任何引号/元字符都是字面量。
    // 窗口放宽到 900：单文件搜索臂（2026-12-16 回检，-H/glob 裁剪的展开项）
    // 拉长了 `const args = [` 到 `'--'` 的字面距离——argv 形状本身没变。
    expect(svc).toMatch(/const args = \[[\s\S]{0,900}'--',\s*\n\s*query,\s*\n\s*dir,\s*\n\s*\]/)
  })
})

describe('read 的 ~ 路径在引号里不展开 → 拼 $HOME（binary 臂仍在）', () => {
  it('POSIX：xxd 的路径带 $HOME 前缀', () => {
    const xxd = buildCommandFromSkillInput('read', { file_path: '~/.pulsemind/mem.md', binary: true }, 'darwin', null)
    expect(xxd).toContain(`xxd "$HOME`)
  })
})

describe('withDefaultSearchDir（search/find 的目录坐标）', () => {
  it('缺省回 workspace；无 workspace 时维持 "."（命令构造器的原默认）', () => {
    expect(withDefaultSearchDir({ query: 'x' }, '/ws')).toEqual({ query: 'x', search_dir: '/ws' })
    expect(withDefaultSearchDir({ query: 'x' })).toEqual({ query: 'x' })
  })

  it('相对路径挂 workspace（与主进程 file-ops resolvePath 同一坐标系）', () => {
    expect(withDefaultSearchDir({ query: 'x', search_dir: 'src' }, '/ws')).toEqual({ query: 'x', search_dir: '/ws/src' })
    expect(withDefaultSearchDir({ query: 'x', search_dir: '.' }, '/ws')).toEqual({ query: 'x', search_dir: '/ws' })
  })

  it('绝对路径与 ~ 原样（~ 由命令构造器的 $HOME 前缀展开）', () => {
    expect(withDefaultSearchDir({ query: 'x', search_dir: '/abs/dir' }, '/ws')).toEqual({ query: 'x', search_dir: '/abs/dir' })
    expect(withDefaultSearchDir({ query: 'x', search_dir: '~/docs' }, '/ws')).toEqual({ query: 'x', search_dir: '~/docs' })
  })

  it('Windows 工作区用反斜杠拼接', () => {
    expect(withDefaultSearchDir({ query: 'x', search_dir: 'src' }, 'C:\\ws')).toEqual({ query: 'x', search_dir: 'C:\\ws\\src' })
  })
})

describe('未知工具名回落：失败退出，不再静默成功', () => {
  // dogfood 2026-11-29 项 3 复跑：放行路径缺 exec_kill 分支时，{pid} 掉进
  // default 臂，旧的 `echo "Unrecognized tool: …"` 以 Exit 0 收场 —— 一次真实
  // 的 kill 变成静默成功的假回执（isError = code !== 0，Exit 0 即成功）。
  // 现在整句仍原样进正文（供诊断），但以 `exit 1` 结算；输入不可信，所以
  // 整句照旧走单引号转义——失败路径不得成为注入面。

  it('POSIX：detail 整句被单引号包住，并以 exit 1 收尾', () => {
    const cmd = buildCommandFromSkillInput('some_unknown_tool', { payload: PAYLOAD }, 'darwin', null)
    expect(cmd.startsWith('echo ')).toBe(true)
    expect(cmd.endsWith('; exit 1')).toBe(true)
    expect(cmd).toContain('Unrecognized tool: some_unknown_tool')
    expect(needleQuoting(cmd, NEEDLE)).toEqual({ occurred: true, allInside: true })
  })

  it.runIf(process.platform !== 'win32')('真 /bin/sh：退出码 1，诊断文本仍进 stdout', () => {
    const cmd = buildCommandFromSkillInput('some_unknown_tool', { pid: 4242 }, 'darwin', null)
    const r = spawnSync('/bin/sh', ['-c', cmd], { encoding: 'utf-8' })
    expect(r.status).toBe(1)
    expect(r.stdout).toContain('Unrecognized tool: some_unknown_tool (pid=4242)')
  })

  it('Windows：Write-Output + 撇号翻倍，并以 ; exit 1 收尾（PS 5.1 没有 &&）', () => {
    const cmd = buildCommandFromSkillInput('bad_tool', { name: "it's" }, 'win32', null)
    expect(cmd.startsWith('Write-Output \'')).toBe(true)
    expect(cmd.endsWith("'; exit 1")).toBe(true)
    expect(cmd).toContain("Unrecognized tool: bad_tool (name=it''s)")
    expect(cmd).not.toContain('&&')
  })

  it('input.command 的直通逃生口不受影响：原样返回，不追加 exit 1', () => {
    const cmd = buildCommandFromSkillInput('some_unknown_tool', { command: 'echo hi' }, 'darwin', null)
    expect(cmd).toBe('echo hi')
  })
})
