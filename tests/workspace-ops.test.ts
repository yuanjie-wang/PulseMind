/**
 * Workspace file ops + content search (PLAN-project-ide 刀二/刀三, 2026-10-31).
 * Three layers, matching the repo's testing discipline:
 *   - the two new write services (svcCreateDirectory / svcRenamePath) against
 *     a REAL temp tree — the guard's baseline deny-roots are the security
 *     contract, so the name-segment and existence rules get a matrix;
 *   - svcSearchWorkspace against the repo's OWN bundled rg binary (the same
 *     resolution production uses, dev path) — the fixed-string flag, case
 *     toggle, cap+truncation and .pulsemind exclusion are the contract;
 *   - wiring scans for the four files whose behavior lives behind real IPC /
 *     real shells (channels, handler, preload, bridge) and the two renderer
 *     surfaces (WorkspaceTree's entry/toggle/exclusion wiring, SearchPanel's
 *     run-summarize-jump chain).
 */
import { beforeAll, afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

// Temp HOME BEFORE the first import — settings-store reads it at module load.
const homeDir = mkdtempSync(join(tmpdir(), 'pulsemind-ws-ops-'))
process.env.HOME = homeDir

const { svcCreateDirectory, svcRenamePath, svcSearchWorkspace, svcReadFilePage, svcFindFiles, svcListDirectory, svcEditFile } = await import('../src/main/services/file-ops')
const { parseSearchLine } = await import('../src/shared/workspace-search')
const { walkTreeSearch, MAX_MATCHES, MAX_WALKED_DIRS } = await import('../src/shared/workspace-tree-search')

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

const rgBin = join(ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg')

let ws: string
beforeAll(() => {
  ws = mkdtempSync(join(tmpdir(), 'pulsemind-ws-fixtures-'))
  writeFileSync(join(ws, 'app.ts'), 'const alpha = 1\nconst beta = alpha + 1\n')
  writeFileSync(join(ws, 'readme.md'), 'hello world\n')
  mkdirSync(join(ws, 'src'))
  writeFileSync(join(ws, 'src', 'util.ts'), 'export const gamma = 3\n')
  // The scratch namespace is excluded from search — plant a hit in it.
  mkdirSync(join(ws, '.pulsemind', 'tmp'), { recursive: true })
  writeFileSync(join(ws, '.pulsemind', 'tmp', 'junk.ts'), 'const alpha = 99\n')
})
afterEach(() => {
  rmSync(join(ws, 'made'), { recursive: true, force: true })
  rmSync(join(ws, 'renamed.txt'), { force: true })
  rmSync(join(ws, 'moved'), { recursive: true, force: true })
})

describe('svcCreateDirectory', () => {
  it('creates a directory (nested, recursive)', async () => {
    const res = await svcCreateDirectory(join(ws, 'made', 'deep'))
    expect(res.success).toBe(true)
    expect(existsSync(join(ws, 'made', 'deep'))).toBe(true)
  })

  it('rejects a relative path', async () => {
    const res = await svcCreateDirectory('made/relative')
    expect(res.success).toBe(false)
    expect(res.error).toContain('absolute')
  })

  it('refuses an existing directory (mkdir recursive would falsely report 已创建, 2026-12-12 Nielsen W2)', async () => {
    mkdirSync(join(ws, 'made'))
    const res = await svcCreateDirectory(join(ws, 'made'))
    expect(res.success).toBe(false)
    expect(res.error).toContain('同名文件夹已存在')
  })

  it('still materializes nested parents when the leaf is new', async () => {
    const res = await svcCreateDirectory(join(ws, 'made', 'nested', 'leaf'))
    expect(res.success).toBe(true)
    expect(existsSync(join(ws, 'made', 'nested', 'leaf'))).toBe(true)
  })
})

describe('svcRenamePath', () => {
  it('renames a file', async () => {
    writeFileSync(join(ws, 'note.txt'), 'x')
    const res = await svcRenamePath(join(ws, 'note.txt'), 'renamed.txt')
    expect(res.success).toBe(true)
    expect(existsSync(join(ws, 'renamed.txt'))).toBe(true)
    expect(existsSync(join(ws, 'note.txt'))).toBe(false)
    rmSync(join(ws, 'note.txt'), { force: true })
  })

  it('renames a directory with its contents', async () => {
    mkdirSync(join(ws, 'moved-src'))
    writeFileSync(join(ws, 'moved-src', 'a.txt'), 'a')
    const res = await svcRenamePath(join(ws, 'moved-src'), 'moved')
    expect(res.success).toBe(true)
    expect(existsSync(join(ws, 'moved', 'a.txt'))).toBe(true)
  })

  it('rejects separators and dot-names before touching the guard', async () => {
    writeFileSync(join(ws, 'n1.txt'), 'x')
    for (const bad of ['../escape.txt', 'a/b.txt', 'a\\b.txt', '.', '..']) {
      const res = await svcRenamePath(join(ws, 'n1.txt'), bad)
      expect(res.success).toBe(false)
      expect(existsSync(join(ws, 'n1.txt'))).toBe(true)
    }
  })

  it('rejects a missing source and an existing target', async () => {
    const missing = await svcRenamePath(join(ws, 'no-such-file.txt'), 'x.txt')
    expect(missing.success).toBe(false)
    expect(missing.error).toContain('不存在')

    writeFileSync(join(ws, 'n2.txt'), 'x')
    writeFileSync(join(ws, 'n3.txt'), 'y')
    const clash = await svcRenamePath(join(ws, 'n2.txt'), 'n3.txt')
    expect(clash.success).toBe(false)
    expect(clash.error).toContain('已存在')
  })

  it('same name is a successful no-op', async () => {
    writeFileSync(join(ws, 'n4.txt'), 'x')
    const res = await svcRenamePath(join(ws, 'n4.txt'), 'n4.txt')
    expect(res.success).toBe(true)
    expect(existsSync(join(ws, 'n4.txt'))).toBe(true)
  })
})

describe('svcSearchWorkspace', () => {
  it('empty query → empty result without spawning rg', async () => {
    const res = await svcSearchWorkspace({ query: '  ', dir: ws, rgPath: rgBin })
    expect(res.ok).toBe(true)
    expect(res.lines).toEqual([])
  })

  it('denies protected roots (deny-roots read jail) and empty dir honestly', async () => {
    mkdirSync(join(homeDir, '.ssh'), { recursive: true })
    writeFileSync(join(homeDir, '.ssh', 'id_rsa'), 'SECRET_TOKEN\n')
    const denied = await svcSearchWorkspace({ query: 'SECRET_TOKEN', dir: join(homeDir, '.ssh'), rgPath: rgBin })
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('protected')
    expect(denied.lines ?? []).toEqual([])

    const emptyDir = await svcSearchWorkspace({ query: 'SECRET_TOKEN', dir: '', rgPath: rgBin })
    expect(emptyDir.ok).toBe(false)
    expect(emptyDir.error).toContain('搜索目录不能为空')
  })

  it('finds hits in `path:line:text` form', async () => {
    const res = await svcSearchWorkspace({ query: 'alpha', dir: ws, rgPath: rgBin })
    expect(res.ok).toBe(true)
    const rows = (res.lines ?? []).map(parseSearchLine)
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows.some((r) => r.path === join(ws, 'app.ts') && r.line === 1 && r.text.includes('alpha'))).toBe(true)
  })

  it('fixed-string search: regex metacharacters match literally', async () => {
    const res = await svcSearchWorkspace({ query: 'alpha + 1', dir: ws, rgPath: rgBin })
    expect(res.ok).toBe(true)
    expect((res.lines ?? []).length).toBeGreaterThanOrEqual(1)
  })

  it('case toggle: insensitive by default, sensitive on demand', async () => {
    writeFileSync(join(ws, 'case.txt'), 'MIXED case\n')
    const loose = await svcSearchWorkspace({ query: 'mixed case', dir: ws, rgPath: rgBin })
    expect((loose.lines ?? []).length).toBeGreaterThanOrEqual(1)
    const strict = await svcSearchWorkspace({ query: 'mixed case', dir: ws, rgPath: rgBin, caseSensitive: true })
    expect(strict.lines ?? []).toHaveLength(0)
    rmSync(join(ws, 'case.txt'))
  })

  it('excludes the .pulsemind scratch namespace', async () => {
    const res = await svcSearchWorkspace({ query: 'alpha', dir: ws, rgPath: rgBin })
    expect((res.lines ?? []).some((l) => l.includes('.pulsemind'))).toBe(false)
  })

  it('caps rows and reports the truncation', async () => {
    mkdirSync(join(ws, 'many'))
    for (let i = 0; i < 5; i++) writeFileSync(join(ws, 'many', `f${i}.txt`), 'needle here\n')
    const res = await svcSearchWorkspace({ query: 'needle', dir: ws, rgPath: rgBin, maxResults: 2 })
    expect(res.ok).toBe(true)
    expect(res.lines).toHaveLength(2)
    expect(res.truncated).toBe(true)
    rmSync(join(ws, 'many'), { recursive: true, force: true })
  })

  it('a missing search dir is an honest error', async () => {
    const res = await svcSearchWorkspace({ query: 'x', dir: join(ws, 'no-such-dir'), rgPath: rgBin })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('不存在')
  })

  // ── 单文件搜索（2026-12-16 回检实锤）：模型把文件路径传 search_dir 曾占
  // search 失败的 160/161（43 个唯一路径里 41 个至今是真实文件）——rg 原生
  // 接受文件参数，直接放行而不是报错教学。
  it('a FILE path searches just that file (was 99% of search failures)', async () => {
    const res = await svcSearchWorkspace({ query: 'gamma', dir: join(ws, 'src', 'util.ts'), rgPath: rgBin })
    expect(res.ok).toBe(true)
    const rows = (res.lines ?? []).map(parseSearchLine)
    expect(rows.length).toBeGreaterThanOrEqual(1)
    expect(rows.every((r) => r.path === join(ws, 'src', 'util.ts'))).toBe(true)
  })

  it('single-file mode ignores include/exclude globs (they cannot apply to one path)', async () => {
    const hit = await svcSearchWorkspace({ query: 'gamma', dir: join(ws, 'src', 'util.ts'), rgPath: rgBin })
    expect((hit.lines ?? []).length).toBeGreaterThanOrEqual(1)
    const globbed = await svcSearchWorkspace({ query: 'gamma', dir: join(ws, 'src', 'util.ts'), rgPath: rgBin, include: ['*.md'] })
    expect(globbed.ok).toBe(true)
    expect((globbed.lines ?? []).length).toBeGreaterThanOrEqual(1)
  })
})

// ── 2026-11-29 去 shell 化：svcReadFilePage / svcFindFiles / svcEditFile

describe('svcReadFilePage（read 去 shell 化）', () => {
  it('window 模式：offset/limit 切页 + 交付行数真相', async () => {
    const p = join(ws, 'page.txt')
    writeFileSync(p, Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join('\n') + '\n')
    const res = await svcReadFilePage({ filePath: p, offset: 3, limit: 5 })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('L3\nL4\nL5\nL6\nL7')
    expect(res.totalLines).toBe(30)
    expect(res.size).toBeGreaterThan(0)
    rmSync(p)
  })

  it('无尾换行：最后一行算一行（wc -l 会少 1）', async () => {
    const p = join(ws, 'notail.txt')
    writeFileSync(p, 'a\nb\nc')
    const res = await svcReadFilePage({ filePath: p })
    expect(res.content).toBe('a\nb\nc')
    expect(res.totalLines).toBe(3)
    rmSync(p)
  })

  it('一个尾换行是终止符不是幽灵空行', async () => {
    const p = join(ws, 'tailnl.txt')
    writeFileSync(p, 'a\n')
    const res = await svcReadFilePage({ filePath: p })
    expect(res.content).toBe('a')
    expect(res.totalLines).toBe(1)
    rmSync(p)
  })

  it('CRLF：\r 留在交付行内（与旧 tail|head 字节一致），行按 \\n 切', async () => {
    const p = join(ws, 'crlf.txt')
    writeFileSync(p, 'a\r\nb\r\nc\r\n')
    const res = await svcReadFilePage({ filePath: p, offset: 2, limit: 1 })
    expect(res.content).toBe('b\r')
    expect(res.totalLines).toBe(3)
    rmSync(p)
  })

  it('offset 越过 EOF：空 content、诚实 totalLines、不凭空造行', async () => {
    const res = await svcReadFilePage({ filePath: join(ws, 'app.ts'), offset: 500 })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('')
    expect(res.totalLines).toBe(2)
  })

  it('NUL 字节 → 诚实拒绝二进制并指路 binary:true / ocr', async () => {
    const p = join(ws, 'bin.dat')
    writeFileSync(p, Buffer.from('ok\x00binary'))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('binary')
    expect(res.error).toContain('binary:true')
    rmSync(p)
  })

  // ── UTF-16 误伤修复（2026-11-30）：UTF-16 每个 ASCII 字符带一个 NUL 字节，
  //    旧的「见 NUL 即判二进制」会把记事本存的「Unicode」文本 100% 拒绝。
  //    判据是 BOM（确定性、不猜），无 BOM 的 UTF-16 与真二进制无法区分，仍拒绝。

  it('UTF-16LE 带 BOM（记事本「Unicode」）：按 BOM 解码正读，不再判二进制', async () => {
    const p = join(ws, 'u16le.txt')
    writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行\n第二行\n', 'utf16le')]))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('第一行\n第二行')
    expect(res.totalLines).toBe(2)
    rmSync(p)
  })

  it('UTF-16BE 带 BOM：同样正读', async () => {
    const p = join(ws, 'u16be.txt')
    const le = Buffer.from('alpha\nbeta\n', 'utf16le')
    const be = Buffer.alloc(le.length)
    for (let i = 0; i < le.length; i += 2) {
      be[i] = le[i + 1]
      be[i + 1] = le[i]
    }
    writeFileSync(p, Buffer.concat([Buffer.from([0xfe, 0xff]), be]))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('alpha\nbeta')
    expect(res.totalLines).toBe(2)
    rmSync(p)
  })

  it('UTF-16 的 CRLF：\\r 同样留在交付行内（与 UTF-8 分支同一口径）', async () => {
    const p = join(ws, 'u16crlf.txt')
    writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('a\r\nb\r\n', 'utf16le')]))
    const res = await svcReadFilePage({ filePath: p, offset: 2, limit: 1 })
    expect(res.content).toBe('b\r')
    expect(res.totalLines).toBe(2)
    rmSync(p)
  })

  it('UTF-16LE + pattern 跳读：解码后按行匹配，绝对行号正确', async () => {
    const p = join(ws, 'u16pat.txt')
    writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('top\nHIT here\n tail\n', 'utf16le')]))
    const res = await svcReadFilePage({ filePath: p, pattern: 'hit' })
    expect(res.ok).toBe(true)
    expect(res.matchCount).toBe(1)
    expect(res.segments).toEqual([{ start: 2, lines: ['HIT here'] }])
    rmSync(p)
  })

  it('UTF-32 BOM：不猜编码，诚实拒绝并指路转码（LE BOM 是 UTF-16LE 的超集）', async () => {
    const p = join(ws, 'u32.txt')
    writeFileSync(p, Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00]))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('UTF-32LE')
    expect(res.error).toContain('iconv')
    rmSync(p)
  })

  it('无 BOM 的 UTF-16：不猜（仍是二进制拒绝），文案指路 iconv', async () => {
    const p = join(ws, 'u16nobom.txt')
    writeFileSync(p, Buffer.from('hello\nworld\n', 'utf16le'))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('binary')
    expect(res.error).toContain('iconv')
    rmSync(p)
  })

  it('UTF-8 BOM 回归：TextDecoder 自己剥（BOM 判读不返回 utf-8，行为不变）', async () => {
    const p = join(ws, 'u8bom.txt')
    writeFileSync(p, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('abc\n')]))
    const res = await svcReadFilePage({ filePath: p })
    expect(res.ok).toBe(true)
    expect(res.content).toBe('abc')
    expect(res.totalLines).toBe(1)
    rmSync(p)
  })

  it('pattern 模式：固定串大小写不敏感，命中 ±context 合并成区间', async () => {
    const p = join(ws, 'find.txt')
    writeFileSync(p, ['top', 'Hit one here', 'after1', 'after2', 'mid', 'second HIT', 'tail1', 'tail2', 'tail3'].join('\n') + '\n')
    const res = await svcReadFilePage({ filePath: p, pattern: 'hit', context: 1 })
    expect(res.ok).toBe(true)
    expect(res.matchCount).toBe(2)
    // 命中在 2 与 6（相隔 3 行）：两个区间 [1..3] 与 [5..7]
    expect(res.segments).toEqual([
      { start: 1, lines: ['top', 'Hit one here', 'after1'] },
      { start: 5, lines: ['mid', 'second HIT', 'tail1'] },
    ])
    expect(res.totalLines).toBe(9)
    expect(res.truncated).toBe(false)
    rmSync(p)
  })

  it('pattern 模式：相邻命中合并为一个区间', async () => {
    const p = join(ws, 'adj.txt')
    writeFileSync(p, 'top\nhit A\nHIT B\nafter\nbottom\n')
    const res = await svcReadFilePage({ filePath: p, pattern: 'hit', context: 1 })
    expect(res.matchCount).toBe(2)
    expect(res.segments).toEqual([{ start: 1, lines: ['top', 'hit A', 'HIT B', 'after'] }])
    rmSync(p)
  })

  it('pattern 模式：空白 pattern 拒绝；交付帽到点截断并如实标记', async () => {
    expect((await svcReadFilePage({ filePath: join(ws, 'app.ts'), pattern: '  ' })).ok).toBe(false)

    const p = join(ws, 'many.txt')
    writeFileSync(p, Array.from({ length: 50 }, (_, i) => `hit ${i + 1}`).join('\n') + '\n')
    const res = await svcReadFilePage({ filePath: p, pattern: 'hit', limit: 10 })
    expect(res.ok).toBe(true)
    expect(res.truncated).toBe(true)
    expect(res.totalLines).toBeUndefined()
    const delivered = (res.segments ?? []).reduce((n, s) => n + s.lines.length, 0)
    expect(delivered).toBeLessThanOrEqual(10)
    expect(res.matchCount).toBeLessThanOrEqual(10)
    rmSync(p)
  })

  it('缺失文件是诚实错误', async () => {
    const res = await svcReadFilePage({ filePath: join(ws, 'ghost.txt') })
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
  })

  it('deny-roots 照挡（~/.ssh）；目录不是常规文件；超长 pattern 拒绝', async () => {
    const denied = await svcReadFilePage({ filePath: '~/.ssh/id_rsa' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toBeTruthy()

    const notFile = await svcReadFilePage({ filePath: ws })
    expect(notFile.ok).toBe(false)
    expect(notFile.error).toContain('not a regular file')

    const tooLong = await svcReadFilePage({ filePath: join(ws, 'app.ts'), pattern: 'x'.repeat(501) })
    expect(tooLong.ok).toBe(false)
    expect(tooLong.error).toContain('pattern too long')
  })

  it('相邻窗口的观望行认领：命中 2 与 5（ctx 1）合成一个区间 [1..6]', async () => {
    const p = join(ws, 'claim.txt')
    writeFileSync(p, 'top\nHIT-A\ngap1\ngap2\nHIT-B\nafter\n')
    const res = await svcReadFilePage({ filePath: p, pattern: 'HIT', context: 1 })
    expect(res.matchCount).toBe(2)
    expect(res.segments).toEqual([{ start: 1, lines: ['top', 'HIT-A', 'gap1', 'gap2', 'HIT-B', 'after'] }])
    rmSync(p)
  })

  it('pattern 模式命中无尾换行的最后一行（EOF 残尾路径）', async () => {
    const p = join(ws, 'no tail hit.txt'.replace(' ', '-'))
    writeFileSync(p, 'x\ny\nHIT')
    const res = await svcReadFilePage({ filePath: p, pattern: 'HIT' })
    expect(res.ok).toBe(true)
    expect(res.matchCount).toBe(1)
    expect(res.segments).toEqual([{ start: 3, lines: ['HIT'] }])
    expect(res.totalLines).toBe(3)
    rmSync(p)
  })
})

describe('svcFindFiles（find 去 shell 化）', () => {
  let fws: string
  beforeAll(() => {
    fws = join(ws, 'ftree')
    mkdirSync(join(fws, 'src', 'deep'), { recursive: true })
    mkdirSync(join(fws, 'node_modules', 'left-pad'), { recursive: true })
    mkdirSync(join(fws, '.git'), { recursive: true })
    mkdirSync(join(fws, '.pulsemind', 'tmp'), { recursive: true })
    writeFileSync(join(fws, 'a.ts'), 'x')
    writeFileSync(join(fws, 'b.TS'), 'x')
    writeFileSync(join(fws, 'notes.md'), 'x')
    writeFileSync(join(fws, '.hidden'), 'x')
    writeFileSync(join(fws, 'src', 'util.ts'), 'x')
    writeFileSync(join(fws, 'src', 'deep', 'x.test.ts'), 'x')
    writeFileSync(join(fws, 'node_modules', 'left-pad', 'index.js'), 'x')
    writeFileSync(join(fws, '.git', 'config'), 'x')
    writeFileSync(join(fws, '.pulsemind', 'tmp', 'junk.ts'), 'x')
  })

  it('pattern 是大小写不敏感的 basename glob', async () => {
    const res = await svcFindFiles({ dir: fws, pattern: '*.ts' })
    expect(res.ok).toBe(true)
    const names = (res.paths ?? []).map((p) => p.split('/').pop())
    expect(names).toContain('a.ts')
    expect(names).toContain('b.TS')
    expect(names).toContain('util.ts')
    expect(names).toContain('x.test.ts')
    expect(names).not.toContain('notes.md')
    expect(res.truncated).toBe(false)
  })

  it('排除 node_modules/.git/.pulsemind 的树内内容；隐藏文件保留（旧 find 语义）', async () => {
    const res = await svcFindFiles({ dir: fws })
    const all = res.paths ?? []
    // 旧 find 的 `-not -path '*/node_modules/*'` 同款语义：树内不可见，目录根
    // 自身仍可被列出（tree 面板「跳过目录自身命中仍显示」的同一先例）
    expect(all.some((p) => /node_modules[/\\]/.test(p))).toBe(false)
    expect(all.some((p) => /\.git[/\\]/.test(p))).toBe(false)
    expect(all.some((p) => /\.pulsemind[/\\]/.test(p))).toBe(false)
    expect(all.some((p) => p.endsWith('.hidden'))).toBe(true)
    // 路径在 guard 解析后的根下（guard.resolved 是拼写级解析，非 realpath）
    expect(all.every((p) => p.startsWith(ws))).toBe(true)
  })

  it('max_depth=1 只列直接子项；type=d 只列目录', async () => {
    const shallow = await svcFindFiles({ dir: fws, pattern: '*.ts', maxDepth: 1 })
    const shallowNames = (shallow.paths ?? []).map((p) => p.split('/').pop())
    expect(shallowNames).toEqual(['a.ts', 'b.TS'])

    const dirs = await svcFindFiles({ dir: fws, type: 'd' })
    const dirNames = (dirs.paths ?? []).map((p) => p.split('/').pop())
    expect(dirNames).toContain('src')
    expect(dirNames).toContain('deep')
    expect(dirNames).not.toContain('util.ts')
  })

  it('帽 + truncated 如实标记', async () => {
    const res = await svcFindFiles({ dir: fws, maxResults: 3 })
    expect(res.ok).toBe(true)
    expect(res.paths).toHaveLength(3)
    expect(res.truncated).toBe(true)
  })

  it('缺失目录是诚实错误', async () => {
    const res = await svcFindFiles({ dir: join(ws, 'no-such-dir') })
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
  })

  it('search_dir 传单个文件：按 basename 匹配该文件本身（不再报不是目录）', async () => {
    const f = join(fws, 'a.ts')
    const all = await svcFindFiles({ dir: f })
    expect(all.ok).toBe(true)
    expect(all.paths).toHaveLength(1)
    expect(all.paths?.[0].endsWith('/a.ts')).toBe(true)
    expect(all.truncated).toBe(false)

    const hit = await svcFindFiles({ dir: f, pattern: '*.TS' })
    expect(hit.paths).toHaveLength(1)
    const miss = await svcFindFiles({ dir: f, pattern: '*.md' })
    expect(miss).toEqual({ ok: true, paths: [], truncated: false })
    const dirOnly = await svcFindFiles({ dir: f, type: 'd' })
    expect(dirOnly).toEqual({ ok: true, paths: [], truncated: false })
  })

  it('deny-roots 照挡（~/.ssh）；dir 缺席按空串走错误路', async () => {
    const denied = await svcFindFiles({ dir: '~/.ssh' })
    expect(denied.ok).toBe(false)
    expect(denied.error).toBeTruthy()

    const missing = await svcFindFiles({} as { dir: string })
    expect(missing.ok).toBe(false)
    expect(missing.error).toBeTruthy()
  })

  it('不可读子树静默跳过，不拖垮整趟 walk', async () => {
    const { chmodSync } = await import('node:fs')
    const pws = join(ws, 'perm-tree')
    mkdirSync(join(pws, 'ghost'), { recursive: true })
    writeFileSync(join(pws, 'visible.md'), 'x')
    writeFileSync(join(pws, 'ghost', 'buried.md'), 'x')
    chmodSync(join(pws, 'ghost'), 0o000)
    try {
      const res = await svcFindFiles({ dir: pws })
      expect(res.ok).toBe(true)
      const names = (res.paths ?? []).map((p) => p.split('/').pop())
      expect(names).toContain('visible.md')
      expect(names).not.toContain('buried.md')
    } finally {
      chmodSync(join(pws, 'ghost'), 0o755)
      rmSync(pws, { recursive: true, force: true })
    }
  })

  it('帽在深层目录截断时，剩余回卷不再产出（truncated 如实）', async () => {
    const cws = join(ws, 'cap-tree')
    mkdirSync(join(cws, 'sub'), { recursive: true })
    for (let i = 0; i < 5; i++) writeFileSync(join(cws, 'sub', `f${i}.md`), 'x')
    writeFileSync(join(cws, 'root.md'), 'x')
    const res = await svcFindFiles({ dir: cws, maxResults: 2 })
    expect(res.ok).toBe(true)
    expect(res.paths).toHaveLength(2)
    expect(res.truncated).toBe(true)
    rmSync(cws, { recursive: true, force: true })
  })
})

describe('svcListDirectory（list_dir 去 shell 化，2026-12-01）', () => {
  let lws: string
  beforeAll(() => {
    lws = mkdtempSync(join(tmpdir(), 'pulsemind-listdir-'))
    writeFileSync(join(lws, 'b.md'), 'bb')
    writeFileSync(join(lws, 'a.ts'), 'aa')
    writeFileSync(join(lws, '.hidden'), 'h')
    mkdirSync(join(lws, 'src'))
    writeFileSync(join(lws, 'src', 'util.ts'), 'export const g = 3\n')
    mkdirSync(join(lws, 'src', 'deep'))
    writeFileSync(join(lws, 'src', 'deep', 'leaf.ts'), 'x')
    mkdirSync(join(lws, 'src', 'deep', 'deeper'))
    writeFileSync(join(lws, 'src', 'deep', 'deeper', 'too-far.ts'), 'x')
  })

  it('非递归：按名排序、含隐藏文件、带 mode/size/mtime 元数据', async () => {
    const res = await svcListDirectory({ dirPath: lws })
    expect(res.ok).toBe(true)
    const names = (res.entries ?? []).map((e) => e.name)
    // locale 排序：'.hidden' 按字母序落在 a.ts 前（ls -la 同款一律按名排）
    expect(names).toContain('a.ts')
    expect(names).toContain('b.md')
    expect(names).toContain('.hidden')
    expect(names).toContain('src')
    const file = (res.entries ?? []).find((e) => e.name === 'b.md')!
    expect(file.isDir).toBe(false)
    expect(file.size).toBe(2)
    expect(file.mode).toMatch(/^-[rwx-]{9}$/)
    expect(file.mtime).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    const dir = (res.entries ?? []).find((e) => e.name === 'src')!
    expect(dir.isDir).toBe(true)
    expect(dir.mode).toMatch(/^d[rwx-]{9}$/)
    expect(res.truncated).toBe(false)
  })

  it('recursive：恰两层、跳过隐藏名、根自身不列出', async () => {
    const res = await svcListDirectory({ dirPath: lws, recursive: true })
    expect(res.ok).toBe(true)
    const paths = res.paths ?? []
    // 第二层（子目录里的内容）在
    expect(paths).toContain(join(lws, 'src', 'util.ts'))
    expect(paths).toContain(join(lws, 'src', 'deep'))
    // 第三层起不出现（旧 find -maxdepth 2 同款）
    expect(paths).not.toContain(join(lws, 'src', 'deep', 'leaf.ts'))
    expect(paths).not.toContain(join(lws, 'src', 'deep', 'deeper', 'too-far.ts'))
    // 隐藏名每一层都跳过
    expect(paths.some((p) => p.endsWith('.hidden'))).toBe(false)
    // 根自身不在列表里
    expect(paths).not.toContain(lws)
  })

  it('offset/limit 分页与 truncated 如实', async () => {
    const all = await svcListDirectory({ dirPath: lws })
    const total = (all.entries ?? []).length
    expect(total).toBeGreaterThan(2)

    const first = await svcListDirectory({ dirPath: lws, limit: 2 })
    expect(first.entries).toHaveLength(2)
    expect(first.truncated).toBe(true)

    const second = await svcListDirectory({ dirPath: lws, offset: 2, limit: 2 })
    expect(second.entries?.map((e) => e.name)).toEqual((all.entries ?? []).slice(2, 4).map((e) => e.name))

    const tail = await svcListDirectory({ dirPath: lws, offset: total - 1, limit: 2 })
    expect(tail.entries).toHaveLength(1)
    expect(tail.truncated).toBe(false)
  })

  it('空目录 → 空窗口；不存在/非目录/空路径 → 诚实失败', async () => {
    const emptyDir = join(lws, 'empty')
    mkdirSync(emptyDir)
    const empty = await svcListDirectory({ dirPath: emptyDir })
    expect(empty).toMatchObject({ ok: true, entries: [] })

    const missing = await svcListDirectory({ dirPath: join(lws, 'nope') })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('不是目录或不存在')

    const notDir = await svcListDirectory({ dirPath: join(lws, 'b.md') })
    expect(notDir.ok).toBe(false)

    const noPath = await svcListDirectory({ dirPath: '' })
    expect(noPath.ok).toBe(false)
    expect(noPath.error).toContain('dir_path is required')
  })
})

describe('svcEditFile contextAfter（edit 落点回执）', () => {
  it('首个替换点行号 + 5 行新正文', async () => {
    const p = join(ws, 'ctx.txt')
    writeFileSync(p, 'l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n')
    const res = await svcEditFile({ filePath: p, oldStr: 'l3', newStr: 'L3-new\nL3b', multi: false })
    expect(res.success).toBe(true)
    expect(res.contextAfter?.startLine).toBe(3)
    // ≤5 行窗口（含替换首行）：新正文的 3..7 行
    expect(res.contextAfter?.text).toBe('L3-new\nL3b\nl4\nl5\nl6')
    rmSync(p)
  })

  it('CRLF 文件：context 取 LF 归一形态，落盘仍是 CRLF', async () => {
    const p = join(ws, 'ctx-crlf.txt')
    writeFileSync(p, 'a\r\nb\r\nc\r\n')
    const res = await svcEditFile({ filePath: p, oldStr: 'b', newStr: 'B\nB2', multi: false })
    expect(res.success).toBe(true)
    expect(res.contextAfter?.startLine).toBe(2)
    expect(res.contextAfter?.text).toBe('B\nB2\nc')
    expect(readFileSync(p, 'utf-8')).toBe('a\r\nB\r\nB2\r\nc\r\n')
    rmSync(p)
  })

  it('multi：context 锚在首个落点', async () => {
    const p = join(ws, 'ctx-multi.txt')
    writeFileSync(p, 'x\nx\nx\n')
    const res = await svcEditFile({ filePath: p, oldStr: 'x', newStr: 'y', multi: true })
    expect(res.success).toBe(true)
    expect(res.replacements).toBe(3)
    expect(res.contextAfter?.startLine).toBe(1)
    expect(res.contextAfter?.text.split('\n')[0]).toBe('y')
    rmSync(p)
  })

  it('empty oldStr is rejected without touching the file', async () => {
    const p = join(ws, 'ctx-empty-old.txt')
    writeFileSync(p, 'abc')
    const res = await svcEditFile({ filePath: p, oldStr: '', newStr: 'X', multi: true })
    expect(res.success).toBe(false)
    expect(res.error).toContain('old_str must not be empty')
    expect(readFileSync(p, 'utf-8')).toBe('abc')
    rmSync(p)
  })

  it('new_str is literal: $&, $1, $$ and $` are not interpreted as replacement patterns', async () => {
    const p = join(ws, 'ctx-literal-new.txt')
    writeFileSync(p, 'before NEEDLE after\n')
    const res = await svcEditFile({ filePath: p, oldStr: 'NEEDLE', newStr: '$&-$1-$$-$`', multi: false })
    expect(res.success).toBe(true)
    expect(readFileSync(p, 'utf-8')).toBe('before $&-$1-$$-$` after\n')
    rmSync(p)
  })
})

describe('svcSearchWorkspace 扩展参数（agent search 真读通道）', () => {
  it('regex 模式：正则语义生效（-F 不再强制）', async () => {
    writeFileSync(join(ws, 're.txt'), 'foo123bar\nfooXbar\n')
    const res = await svcSearchWorkspace({ query: 'foo\\d+', dir: ws, regex: true, rgPath: rgBin })
    const rows = res.lines ?? []
    expect(rows.some((l) => l.includes('foo123bar'))).toBe(true)
    expect(rows.some((l) => l.includes('fooXbar'))).toBe(false)
    rmSync(join(ws, 're.txt'))
  })

  it('非法 regex：ok:false 诚实报错（不再伪装成空结果）', async () => {
    const res = await svcSearchWorkspace({ query: 'foo(', dir: ws, regex: true, rgPath: rgBin })
    expect(res.ok).toBe(false)
    expect(res.error).toBeTruthy()
  })

  it('include/exclude glob：逐个 -g 进 argv', async () => {
    const res = await svcSearchWorkspace({ query: 'gamma', dir: ws, regex: false, include: ['*.ts'], exclude: ['*.spec.ts'], rgPath: rgBin })
    expect(res.ok).toBe(true)
    expect((res.lines ?? []).some((l) => l.includes('util.ts'))).toBe(true)
  })

  it('context 行以 path-line-text 形态打印（--no-heading 的 -C 语义）', async () => {
    writeFileSync(join(ws, 'ctxs.txt'), 'before\nthe needle here\nafter\n')
    const res = await svcSearchWorkspace({ query: 'needle', dir: ws, context: 1, rgPath: rgBin })
    const rows = res.lines ?? []
    expect(rows.some((l) => /ctxs\.txt-\d+-before/.test(l))).toBe(true)
    expect(rows.some((l) => /ctxs\.txt:\d+:the needle here/.test(l))).toBe(true)
    expect(rows.some((l) => /ctxs\.txt-\d+-after/.test(l))).toBe(true)
    rmSync(join(ws, 'ctxs.txt'))
  })

  it('files_with_matches / count 模式', async () => {
    const files = await svcSearchWorkspace({ query: 'gamma', dir: ws, outputMode: 'files_with_matches', rgPath: rgBin })
    expect(files.ok).toBe(true)
    expect((files.lines ?? []).every((l) => !/:\d+:/.test(l))).toBe(true)
    expect((files.lines ?? []).some((l) => l.includes('util.ts'))).toBe(true)

    const counts = await svcSearchWorkspace({ query: 'gamma', dir: ws, outputMode: 'count', rgPath: rgBin })
    expect(counts.ok).toBe(true)
    expect((counts.lines ?? []).some((l) => /util\.ts:1$/.test(l))).toBe(true)
  })
})

describe('parseSearchLine', () => {
  it('parses the rg --no-heading row, including Windows drive paths', () => {
    expect(parseSearchLine('/w/app.ts:12:const alpha = 1')).toEqual({ path: '/w/app.ts', line: 12, text: 'const alpha = 1' })
    expect(parseSearchLine('C:\\w\\app.ts:3:hello')).toEqual({ path: 'C:\\w\\app.ts', line: 3, text: 'hello' })
  })

  it('keeps a row whose match text is empty; rejects non-rows', () => {
    expect(parseSearchLine('/w/empty.ts:5:')).toEqual({ path: '/w/empty.ts', line: 5, text: '' })
    expect(parseSearchLine('summary line 42 of text')).toBeNull()
    expect(parseSearchLine('/w/app.ts:zero:text')).toBeNull()
  })
})

describe('walkTreeSearch (tree filename filter — the 2026-10-31 「漏」 fixes)', () => {
  type Entry = { name: string; path: string; isDir: boolean }
  const fixture: Record<string, Entry[]> = {
    '/ws': [
      { name: 'src', path: '/ws/src', isDir: true },
      { name: 'docs', path: '/ws/docs', isDir: true },
      { name: 'node_modules', path: '/ws/node_modules', isDir: true },
      { name: 'readme.md', path: '/ws/readme.md', isDir: false },
    ],
    '/ws/src': [
      { name: 'deep', path: '/ws/src/deep', isDir: true },
      { name: 'util.ts', path: '/ws/src/util.ts', isDir: false },
    ],
    '/ws/src/deep': [{ name: 'alpha.ts', path: '/ws/src/deep/alpha.ts', isDir: false }],
    '/ws/docs': [{ name: 'notes.md', path: '/ws/docs/notes.md', isDir: false }],
    '/ws/node_modules': [{ name: 'left-pad', path: '/ws/node_modules/left-pad', isDir: true }],
    '/ws/node_modules/left-pad': [{ name: 'index.js', path: '/ws/node_modules/left-pad/index.js', isDir: false }],
    '/ws/.git': [{ name: 'config', path: '/ws/.git/config', isDir: false }],
    '/ws/.pulsemind': [{ name: 'scratch.md', path: '/ws/.pulsemind/scratch.md', isDir: false }],
  }
  const walkedDirs: string[] = []
  const listDir = async (dir: string): Promise<{ entries: Entry[] } | null> => {
    walkedDirs.push(dir)
    return fixture[dir] ? { entries: fixture[dir] } : null
  }
  type WalkNode = { key: string; isLeaf?: boolean; children?: WalkNode[] }
  const flat = (nodes: WalkNode[], out: WalkNode[] = []): WalkNode[] => {
    for (const n of nodes) {
      out.push(n)
      if (n.children) flat(n.children, out)
    }
    return out
  }

  it('keeps a matched directory whose subtree has no further matches (leak #1)', async () => {
    const res = await walkTreeSearch('/ws', 'docs', listDir)
    // Old builder dropped any dir with children.length === 0 — searching a
    // folder's own name showed NOTHING.
    const docs = flat(res.nodes).find((n) => n.key === '/ws/docs')
    expect(docs).toBeDefined()
    expect(docs.isLeaf).toBe(true)
    expect(res.expanded).toEqual([])
  })

  it('nested file matches with the ancestor chain expanded', async () => {
    const res = await walkTreeSearch('/ws', 'ALPHA', listDir) // case-insensitive
    const file = flat(res.nodes).find((n) => n.key === '/ws/src/deep/alpha.ts')
    expect(file).toBeDefined()
    expect(file.isLeaf).toBe(true)
    expect([...res.expanded].sort()).toEqual(['/ws/src', '/ws/src/deep']) // post-order by construction; rc-tree doesn't care
  })

  it('skips node_modules/.git/.pulsemind at every depth — the budget stays on user files (leak #2)', async () => {
    walkedDirs.length = 0
    const inside = await walkTreeSearch('/ws', 'index.js', listDir)
    expect(inside.nodes).toEqual([]) // the only 'index.js' lives in node_modules
    const inside2 = await walkTreeSearch('/ws', 'config', listDir)
    expect(inside2.nodes).toEqual([]) // .git's config is invisible
    expect(walkedDirs).not.toContain('/ws/node_modules')
    expect(walkedDirs).not.toContain('/ws/.git')
    expect(walkedDirs).not.toContain('/ws/.pulsemind')
  })

  it('a skipped directory whose OWN name matches still shows, as a leaf', async () => {
    const res = await walkTreeSearch('/ws', 'node_modules', listDir)
    const node = flat(res.nodes).find((n) => n.key === '/ws/node_modules')
    expect(node).toBeDefined()
    expect(node.isLeaf).toBe(true)
  })

  it('caps at MAX_MATCHES and reports truncated', async () => {
    const big: Record<string, Entry[]> = {
      '/cap': [{ name: 'sub', path: '/cap/sub', isDir: true }],
      '/cap/sub': [],
    }
    for (let i = 0; i < 150; i++) big['/cap/sub'].push({ name: `zz${i}.ts`, path: `/cap/sub/zz${i}.ts`, isDir: false })
    const res = await walkTreeSearch('/cap', 'zz', async (dir) => (big[dir] ? { entries: big[dir] } : null))
    expect(res.truncated).toBe(true)
    // The cap is honest: matched FILES stop at 100 (the rendered tree adds the
    // ancestor dir on top), matching what the truncation hint promises.
    const leaves = flat(res.nodes).filter((n) => n.isLeaf)
    expect(leaves.length).toBe(MAX_MATCHES)
  })

  it('caps the walked dirs and reports truncated — late hits are missing honestly', async () => {
    const deep: Record<string, Entry[]> = { '/deep': [] }
    for (let i = 0; i <= MAX_WALKED_DIRS + 50; i++) {
      const d = `/deep/d${String(i).padStart(4, '0')}`
      deep['/deep'].push({ name: `d${String(i).padStart(4, '0')}`, path: d, isDir: true })
      deep[d] = [{ name: 'filler.txt', path: `${d}/filler.txt`, isDir: false }]
    }
    deep['/deep/d0450'] = [{ name: 'needle-file.md', path: '/deep/d0450/needle-file.md', isDir: false }]
    deep['/deep/d0000'].unshift({ name: 'needle-early.md', path: '/deep/d0000/needle-early.md', isDir: false })
    const res = await walkTreeSearch('/deep', 'needle', async (dir) => (deep[dir] ? { entries: deep[dir] } : null))
    const hits = flat(res.nodes).map((n) => n.key)
    expect(hits).toContain('/deep/d0000/needle-early.md')
    expect(hits).not.toContain('/deep/d0450/needle-file.md')
    expect(res.truncated).toBe(true)
  })

  it('unlistable directories are skipped without aborting the walk', async () => {
    const partial: Record<string, Entry[] | null> = {
      '/p': [
        { name: 'ghost', path: '/p/ghost', isDir: true },
        { name: 'real.md', path: '/p/real.md', isDir: false },
      ],
      '/p/ghost': null,
    }
    const res = await walkTreeSearch('/p', 'real', async (dir) => (partial[dir] ? { entries: partial[dir] as Entry[] } : null))
    expect(flat(res.nodes).map((n) => n.key)).toEqual(['/p/real.md'])
  })

  it('the component hands the host listDir bridge to the shared walk', () => {
    const tree = read('src/renderer/src/components/workbench/WorkspaceTree.tsx')
    expect(tree).toContain('walkTreeSearch(root, debounced')
    expect(tree).toContain('window.electronAPI.listDir(dir)')
    expect(tree).not.toContain('function walkMatches')
  })
})

describe('wiring: channels → handler → preload → bridge', () => {
  const channels = read('src/shared/ipc-channels.ts')
  const handler = read('src/main/ipc/file-ops.handler.ts')
  const preload = read('src/preload/index.ts')
  const bridge = read('src/shared/types/electron-bridge.ts')

  it('the three channels are declared, handled, bridged and typed', () => {
    for (const name of ['UTIL_CREATE_DIR', 'UTIL_RENAME_PATH', 'UTIL_SEARCH_WORKSPACE']) {
      expect(channels).toContain(`${name}:`)
    }
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_CREATE_DIR')
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_RENAME_PATH')
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_SEARCH_WORKSPACE')
    expect(preload).toContain('createDir: (dirPath: string)')
    expect(preload).toContain('renamePath: (oldPath: string, newName: string)')
    expect(preload).toContain('searchWorkspace: (input: {')
    expect(preload).toMatch(/searchWorkspace[\s\S]{0,120}caseSensitive\?: boolean/)
    expect(bridge).toContain('createDir: (dirPath: string)')
    expect(bridge).toContain('renamePath: (oldPath: string, newName: string)')
    expect(bridge).toContain('searchWorkspace: (input: {')
    expect(bridge).toMatch(/searchWorkspace[\s\S]{0,120}caseSensitive\?: boolean/)
  })

  it('the search service is rg-based, fixed-string, capped and kills at the cap', () => {
    const svc = read('src/main/services/file-ops.ts')
    expect(svc).toContain('getBundledRipgrepPath()')
    // -F 仍是缺省（regex: true 才放开）——UI 搜索框的固定串语义不变
    expect(svc).toMatch(/'--no-heading',\s*\n\s*\/\/ 单文件时 rg 默认省略文件名前缀[\s\S]*?\.\.\.\(singleFile \? \['-H'\] : \[\]\),\s*\n\s*\.\.\.\(input\.regex \? \[\] : \['-F'\]\)/)
    // 单文件模式（2026-12-16）：文件路径放行 + glob 丢弃——曾是 search 失败的 160/161
    expect(svc).toMatch(/const singleFile = st\.isFile\(\)/)
    expect(svc).toMatch(/\.\.\.\(singleFile \? \[\] : globArgs\)/)
    expect(svc).toContain("'-g',")
    expect(svc).toContain("'!.pulsemind/**'")
    expect(svc).toContain("child.kill('SIGKILL')")
  })

  it('去 shell 化三链路（2026-11-29）：channel→handler→preload→bridge→HOST_METHOD_KEYS→mainHost', () => {
    const keys = read('src/renderer/src/agent/host/types.ts')
    const mainHost = read('src/main/agent/main-host.ts')

    for (const name of ['UTIL_READ_FILE_PAGE', 'UTIL_FIND_FILES', 'UTIL_LIST_DIRECTORY']) {
      expect(channels).toContain(`${name}:`)
    }
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_READ_FILE_PAGE')
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_FIND_FILES')
    expect(handler).toContain('ipcMain.handle(IPC_CHANNELS.UTIL_LIST_DIRECTORY')
    expect(preload).toContain('readFilePage: (input: {')
    expect(preload).toContain('findFiles: (input: {')
    expect(preload).toContain('listDirectory: (input: {')
    expect(bridge).toContain('readFilePage: (input: {')
    expect(bridge).toContain('findFiles: (input: {')
    expect(bridge).toContain('listDirectory: (input: {')
    // agent 执行器的直连面（searchWorkspace 早已在 bridge，此刻才进 host 白名单）
    expect(keys).toContain("'readFilePage'")
    expect(keys).toContain("'searchWorkspace'")
    expect(keys).toContain("'findFiles'")
    expect(keys).toContain("'listDirectory'")
    expect(mainHost).toContain('readFilePage: (input) => fileOps.svcReadFilePage(input)')
    expect(mainHost).toContain('searchWorkspace: (input) => fileOps.svcSearchWorkspace(input)')
    expect(mainHost).toContain('findFiles: (input) => fileOps.svcFindFiles(input)')
    expect(mainHost).toContain('listDirectory: (input) => fileOps.svcListDirectory(input)')
  })

  it('schema-parity 与 script facade 同源（2026-11-29）', () => {
    const tools = read('src/renderer/src/tools/built-in-tools.ts')
    const exec = read('src/renderer/src/agent/tool-executors.ts')
    const facade = read('src/main/script/facade.ts')
    const svcSrc = read('src/main/services/file-ops.ts')

    // find schema 不再有 extra_args（旧 shell find 的注入面随臂退役）
    expect(tools).not.toContain('extra_args')
    // read 的 pattern/context 被执行器真读（webfetch 死参数教训的负控）
    expect(exec).toContain("typeof t.input?.pattern === 'string'")
    expect(exec).toMatch(/readFilePage\(\{[\s\S]{0,200}pattern: patternInput/)
    // search 执行器固定走服务（regex 模式 + 帽 + 诚实截断），不再经命令构建器
    expect(exec).toContain('regex: true')
    expect(exec).toContain('maxResults: SEARCH_RESULT_CAP')
    expect(exec).not.toContain("buildCommandFromSkillInput('search'")
    expect(exec).not.toContain("buildCommandFromSkillInput('find'")
    // list_dir 同刀原生（2026-12-01）：直连 host.listDirectory，构建器臂退役
    expect(exec).toContain('getHost().listDirectory(')
    expect(exec).not.toContain("buildCommandFromSkillInput('list_dir'")
    expect(svcSrc).toContain('export async function svcListDirectory')
    // script facade 同一服务面
    expect(facade).toContain('findFiles')
    expect(svcSrc).toContain('export async function svcReadFilePage')
    expect(svcSrc).toContain('export async function svcFindFiles')
    // contextAfter 进 EditFileResult（renderer edit 落点回执的消费源）
    expect(svcSrc).toContain('contextAfter')
    expect(bridge).toContain('contextAfter')
  })
})

describe('wiring: WorkspaceTree entry surface', () => {
  const tree = read('src/renderer/src/components/workbench/WorkspaceTree.tsx')

  it('刀一 verify entry is hidden behind a false flag — strip wiring stays', () => {
    expect(tree).toContain('const VERIFY_ENTRY_ENABLED = false')
    expect(tree).toMatch(/\{VERIFY_ENTRY_ENABLED && \(/)
    expect(tree).toContain('<VerifyPanel workspaceDir={workspaceDir}')
  })

  it('全文搜索入口从树工具条退场（2026-11-01 用户裁定：普通模式保持简洁）', () => {
    // 按钮与树列底条 strip 一并退场（SearchPanel 的 strip 变体随之删除）——
    // 该能力的唯一入口是沉浸左卡切换器（WorkspacePane 的 SearchPanel，
    // secondary-window.test.ts 钉）。
    expect(tree).not.toContain('aria-label="全文搜索"')
    expect(tree).not.toContain('contentSearchOpen')
    expect(tree).not.toContain("from './SearchPanel'")
  })

  it('strips are mutually exclusive — diff and verify close each other', () => {
    expect(tree).toMatch(/const showDiff = async[\s\S]{0,200}setVerifyOpen\(false\)/)
    expect(tree).toMatch(/const closeStrips = [\s\S]{0,120}setDiffTarget\(null\)[\s\S]{0,160}setVerifyOpen\(false\)/)
  })

  it('新建 dropdown renders in the immersive form only; 重命名 row action is wired via the context menu', () => {
    // 2026-11-01 用户裁定：只有沉浸模式提供全量的编辑和操作能力，普通模式
    // 保持简洁——新建按钮随 WorkspaceTree 的 immersive prop 门控。
    expect(tree).toMatch(/\{immersive && \(\s*<Dropdown/)
    expect(tree).toContain("label: t('workspaceTree.newFile')")
    expect(tree).toContain("label: t('workspaceTree.newFolder')")
    expect(tree).toContain('onRename={requestRename}')
    // 2027-01-01：悬停钮撤掉，重命名在行右键菜单里（带图标）。
    expect(tree).toContain("{ key: 'rename', label: t('workspaceTree.rename'), icon: <EditOutlined")
    expect(tree).not.toContain('workspaceTree.renameAria')
    expect(tree).toContain('window.electronAPI.createDir(target)')
    expect(tree).toContain("window.electronAPI.writeFile({ filePath: target, content: '' })")
    expect(tree).toContain('window.electronAPI.renamePath(entry.path, name)')
  })

  it('after create/rename the affected level re-lists in place (replaceLevel, no remount)', () => {
    expect(tree).toMatch(/const relistDir = async[\s\S]{0,400}replaceLevel\(prev\.entries, roots, dir, res\.entries\)/)
    expect(tree).not.toMatch(/const relistDir = async[\s\S]{0,400}setTick/)
  })
})

describe('wiring: SearchPanel run-summarize-jump chain', () => {
  const panel = read('src/renderer/src/components/workbench/SearchPanel.tsx')

  it('debounced input, min length, bridge call, line reveal on click', () => {
    expect(panel).toContain('SEARCH_DEBOUNCE_MS = 400')
    expect(panel).toContain('MIN_QUERY_LEN = 2')
    expect(panel).toContain('.searchWorkspace({ query: debounced, dir, caseSensitive, maxResults: DEFAULT_MAX_RESULTS })')
    expect(panel).toContain("openInPreviewPane(r.path, { mode: 'line', line: r.line })")
    expect(panel).toContain("import { parseSearchLine, type WorkspaceSearchRow } from '../../../../shared/workspace-search'")
  })

  it('truncation is surfaced, never passed off as a complete list', () => {
    expect(panel).toContain('shown.truncated &&')
    expect(panel).toContain("t('searchPanel.truncated', { count: shown.rows.length })")
  })
})
