import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  createTsServiceWith,
  loadTsModuleFrom,
  tsDefinitionWith,
  tsReferencesWith,
  tsQuickInfoWith,
  tsResolveIdentifiersWith,
  tsCompletionWith,
  tsCompletionInfoWith,
  tsDiagnosticsWith,
  tsFormatWith,
  tsRenameWith,
  tsCodeActionsWith,
  disposeTsService,
  setTsFileListProvider,
} from '../src/main/code-index/ts-service'
import { applyTextEditsToText } from '../src/shared/code-index/text-edits'

// ── TS 语义层直测（2026-12-31 第三刀）──
// typescript 5.9.3 是纯 JS CJS（无原生 ABI 问题）→ vitest 直跑。主进程的 DB
// 导入链（better-sqlite3）在 node 下不可加载——service 整合组 mock 掉
// code-symbols.db（只喂文件表），语义查询全部真跑仓库自带 TS 引擎。

const hoisted = vi.hoisted(() => ({
  files: [] as string[],
}))

vi.mock('../src/main/storage/code-symbols.db', () => ({
  listIndexedFiles: () => new Map(hoisted.files.map((f) => [f, { id: 0, hash: '', mtimeMs: 0, size: 0 }])),
  lookupSymbolsByName: () => [],
  searchSymbolsByPrefix: () => [],
  lookupCallersByName: () => [],
  lookupCalleesByName: () => [],
  lookupHierarchyByName: () => [],
  getFileSymbols: () => [],
  getFileImports: () => [],
  upsertIndexedFile: () => undefined,
  deleteIndexedFile: () => undefined,
  gcUnusedNames: () => undefined,
  deleteProjectIndex: () => undefined,
  getIndexedFile: () => null,
  countIndexedFiles: () => 0,
}))

const A_TS = `export class Box {
  open(): void {
    return
  }
}
export class Crate {
  open(): void {
    return
  }
}
`
const B_TS = `import { Box, Crate } from './a'

function use(b: Box, c: Crate): number {
  b.open()
  c.open()
  return 1
}
`
const C_TS = `function solo(x: number) {
  return solo(x)
}
`
const E_TS = `export const label = "open"
`

let root = ''
let aPath = ''
let bPath = ''
let cPath = ''
let ePath = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'pm-ts-service-'))
  aPath = join(root, 'a.ts')
  bPath = join(root, 'b.ts')
  cPath = join(root, 'c.ts')
  writeFileSync(aPath, A_TS)
  writeFileSync(bPath, B_TS)
  writeFileSync(cPath, C_TS)
  ePath = join(root, 'e.ts')
  writeFileSync(ePath, E_TS)
})

afterAll(() => {
  disposeTsService(root)
  rmSync(root, { recursive: true, force: true })
})

function offsetOf(text: string, needle: string, occurrence = 0): number {
  let idx = -1
  let from = 0
  for (let i = 0; i <= occurrence; i++) {
    idx = text.indexOf(needle, from)
    if (idx < 0) throw new Error(`not found: ${needle}`)
    from = idx + 1
  }
  return idx
}

describe('ts-service: LS 语义查询（真 TS 引擎）', () => {
  const ts = loadTsModuleFrom([resolve(__dirname, '../package.json')])

  it('仓库 devDep typescript 可加载（解析序 ②）', () => {
    expect(ts).not.toBeNull()
    expect(typeof ts!.createLanguageService).toBe('function')
  })

  it('类型感知跳转：b.open() 落在 Box.open（不是 Crate.open）', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    try {
      const text = B_TS
      const off = offsetOf(text, 'b.open()') + 2 // 指向 open
      const hits = tsDefinitionWith(e, bPath, off)
      expect(hits).not.toBeNull()
      expect(hits!.length).toBeGreaterThan(0)
      const hit = hits![0]
      expect(hit.path).toBe(aPath)
      expect(hit.line).toBe(2) // Box.open
      expect(hit.col).toBe(2)
      expect(hit.containerName ?? '').toContain('Box')
      expect(hit.containerName ?? '').not.toContain('Crate')
    } finally {
      // entry 独立于模块级缓存，无需 dispose
    }
  })

  it('语义引用精确到类型：Box.open 的引用不混入 Crate.open / c.open', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    const off = offsetOf(B_TS, 'b.open()') + 2
    const hits = tsReferencesWith(e, bPath, off)
    expect(hits).not.toBeNull()
    const summary = hits!.map((h) => `${h.path === aPath ? 'a' : 'b'}:${h.line}`).sort()
    expect(summary).toEqual(['a:2', 'b:4'])
  })

  it('quickInfo 返回类型签名文本', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    const off = offsetOf(B_TS, 'b.open()') + 2
    const qi = tsQuickInfoWith(e, bPath, off)
    expect(qi).not.toBeNull()
    expect(qi!).toContain('Box.open')
  })

  it('批量语义目标（边补强）：checker 直接给出声明目标——b.open → Box.open、c.open → Crate.open、递归 → solo', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath, cPath] })
    const bOpen = offsetOf(B_TS, 'b.open()') + 2
    const cOpen = offsetOf(B_TS, 'c.open()') + 2
    const cSolo = offsetOf(C_TS, 'return solo(x)') + 'return '.length
    const ans = tsResolveIdentifiersWith(e, bPath, [bOpen, cOpen])
    expect(ans).not.toBeNull()
    expect(ans![0]!.length).toBeGreaterThan(0)
    expect(ans![0]![0]).toMatchObject({ path: aPath, line: 2, name: 'open', kind: 'method', containerName: 'Box', local: false })
    expect(ans![1]![0]).toMatchObject({ path: aPath, line: 7, name: 'open', kind: 'method', containerName: 'Crate', local: false })
    const sol = tsResolveIdentifiersWith(e, cPath, [cSolo])
    expect(sol![0]![0]).toMatchObject({ path: cPath, line: 1, name: 'solo', kind: 'function', local: false })
  })

  it('局部声明标 local=true（形参/函数体内变量不当作索引符号）；无符号位置给 null', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath, ePath] })
    const paramB = offsetOf(B_TS, 'b: Box')
    const ans = tsResolveIdentifiersWith(e, bPath, [paramB, offsetOf(E_TS, 'open')])
    expect(ans![0]![0]).toMatchObject({ name: 'b', kind: 'variable', local: true })
    expect(ans![1]).toBeNull() // 字符串字面量里的 open 不是符号
  })

  it('符号门：字符串字面量里的同名词不算 TS 符号（返回 null → 语法层回落）', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath, ePath] })
    const off = offsetOf(E_TS, 'open')
    expect(tsReferencesWith(e, ePath, off)).toBeNull()
    expect(tsDefinitionWith(e, ePath, off)).toBeNull()
    expect(tsQuickInfoWith(e, ePath, off)).toBeNull()
  })

  it('solution-style 根 tsconfig（files:[] + references）：回退索引文件表，跨文件语义可用', () => {
    const solRoot = mkdtempSync(join(tmpdir(), 'pm-ts-solution-'))
    setTsFileListProvider((r) => (r === solRoot ? [join(solRoot, 'a.ts'), join(solRoot, 'b.ts')] : []))
    try {
      writeFileSync(join(solRoot, 'tsconfig.json'), JSON.stringify({ files: [], references: [{ path: './tsconfig.web.json' }] }))
      writeFileSync(join(solRoot, 'a.ts'), A_TS)
      writeFileSync(join(solRoot, 'b.ts'), B_TS)
      const e = createTsServiceWith(ts!, solRoot)
      const off = offsetOf(B_TS, 'b.open()') + 2
      const hits = tsDefinitionWith(e, join(solRoot, 'b.ts'), off)
      expect(hits).not.toBeNull()
      expect(hits![0].path).toBe(join(solRoot, 'a.ts'))
      expect(hits![0].line).toBe(2)
    } finally {
      setTsFileListProvider(() => [])
      rmSync(solRoot, { recursive: true, force: true })
    }
  })

  it('ensureScriptFile：索引表为空时查询文件自动登记进 program（不抛 Could not find source file）', () => {
    const solRoot = mkdtempSync(join(tmpdir(), 'pm-ts-ensure-'))
    try {
      writeFileSync(join(solRoot, 'tsconfig.json'), JSON.stringify({ files: [], references: [] }))
      writeFileSync(join(solRoot, 'a.ts'), A_TS)
      writeFileSync(join(solRoot, 'b.ts'), B_TS)
      const e = createTsServiceWith(ts!, solRoot)
      const off = offsetOf(B_TS, 'b.open()') + 2
      const b = join(solRoot, 'b.ts')
      expect(tsDefinitionWith(e, b, off)).toBeNull()
      e.ensureScriptFile(b)
      const hits = tsDefinitionWith(e, b, off)
      expect(hits).not.toBeNull()
      expect(hits![0].path).toBe(join(solRoot, 'a.ts'))
    } finally {
      rmSync(solRoot, { recursive: true, force: true })
    }
  })

  it('loadTsModuleFrom：项目自带优先，其次回落，皆无 → null', () => {
    const proj = mkdtempSync(join(tmpdir(), 'pm-ts-proj-'))
    try {
      // ① 项目自带（伪包带 marker）
      mkdirSync(join(proj, 'node_modules/typescript'), { recursive: true })
      writeFileSync(join(proj, 'node_modules/typescript/package.json'), '{"name":"typescript","main":"index.js"}')
      writeFileSync(join(proj, 'node_modules/typescript/index.js'), "module.exports = { marker: 'project-local', createLanguageService: () => null }")
      const local = loadTsModuleFrom([join(proj, 'package.json'), resolve(__dirname, '../package.json')]) as unknown as { marker?: string }
      expect(local?.marker).toBe('project-local')
      // ② 无本地 → 回落仓库 devDep（有 createLanguageService 即真模块）
      const fallback = loadTsModuleFrom([resolve(__dirname, '../package.json')]) as unknown as { version?: string }
      expect(typeof fallback?.version).toBe('string')
      // ③ 皆无 → null（孤立目录——不会被 proj 的 node_modules 兜到）
      const empty = mkdtempSync(join(tmpdir(), 'pm-ts-empty-'))
      try {
        expect(loadTsModuleFrom([join(empty, 'package.json')])).toBeNull()
      } finally {
        rmSync(empty, { recursive: true, force: true })
      }
    } finally {
      rmSync(proj, { recursive: true, force: true })
    }
  })
})

describe('ts-service: 语义补全 + 编辑器内存 overlay（第六刀）', () => {
  const ts = loadTsModuleFrom([resolve(__dirname, '../package.json')])

  it('成员补全：b. 之后返回 Box 成员的 open（TS 语义）', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    const off = offsetOf(B_TS, 'b.open()') + 2 // b. 之后 / open 之前
    e.setOverlay(bPath, B_TS)
    const items = tsCompletionWith(e, bPath, off)
    const open = items.find((it) => it.name === 'open')
    expect(open).toBeTruthy()
    expect(open!.kind).toBe('method')
  })

  it('overlay：未落盘的新局部变量与未保存成员输入都能补全', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    const overlay = `import { Box } from './a'\nfunction use(b: Box): void {\n  const localFreshName = 1\n  loc\n  b.op\n}\n`
    e.setOverlay(bPath, overlay)
    const localOff = overlay.indexOf('  loc\n') + '  loc'.length
    expect(tsCompletionWith(e, bPath, localOff).some((it) => it.name === 'localFreshName')).toBe(true)
    const memberOff = overlay.indexOf('  b.op\n') + '  b.op'.length
    expect(tsCompletionWith(e, bPath, memberOff).some((it) => it.name === 'open')).toBe(true)
  })

  it('overlay 切换文件即顶掉旧 overlay（旧文件回落磁盘快照）', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    e.setOverlay(bPath, `export function freshOnlyB() { return 1 }\n`)
    e.setOverlay(aPath, A_TS)
    const off = offsetOf(B_TS, 'b.open()') + 2
    const items = tsCompletionWith(e, bPath, off)
    expect(items.some((it) => it.name === 'open')).toBe(true)
    expect(items.some((it) => it.name === 'freshOnlyB')).toBe(false)
    // clearOverlay 后同样回落磁盘（不把未落盘文本留给后续语义查询）
    e.setOverlay(bPath, `export function freshOnlyB() { return 1 }\n`)
    e.clearOverlay()
    const afterClear = tsCompletionWith(e, bPath, off)
    expect(afterClear.some((it) => it.name === 'freshOnlyB')).toBe(false)
    expect(afterClear.some((it) => it.name === 'open')).toBe(true)
  })
})

describe('service 语义臂（mock DB + 真 TS 引擎）', () => {
  it('findDefinition 语义优先：b.open() → Box.open 候选', async () => {
    const svc = await import('../src/main/code-index/service')
    setTsFileListProvider((r) => (r === root ? [aPath, bPath] : []))
    hoisted.files = [aPath, bPath]
    const res = svc.findDefinition(root, bPath, 4, 4)
    expect(res.word).toBe('open')
    expect(res.candidates.length).toBe(1)
    expect(res.candidates[0].path).toBe(aPath)
    expect(res.candidates[0].line).toBe(2)
    expect(res.candidates[0].containerName ?? '').toContain('Box')
  })

  it('findReferences 语义臂：total/groups 精确，声明位 role=declaration', async () => {
    const svc = await import('../src/main/code-index/service')
    const res = svc.findReferences(root, bPath, 4, 4)
    expect(res.word).toBe('open')
    expect(res.total).toBe(2)
    expect(res.rawTotal).toBe(2)
    const paths = res.groups.map((g) => g.path).sort()
    expect(paths).toEqual([aPath, bPath].sort())
    const aGroup = res.groups.find((g) => g.path === aPath)!
    expect(aGroup.hits[0].role).toBe('declaration')
    const bGroup = res.groups.find((g) => g.path === bPath)!
    expect(bGroup.hits[0].role).toBe('reference')
    expect(bGroup.hits[0].line).toBe(4)
  })

  it('getHover：语义档出 TS 签名 + kind/container 从大纲补齐', async () => {
    const svc = await import('../src/main/code-index/service')
    const res = svc.getHover(root, bPath, 4, 4)
    expect(res.word).toBe('open')
    expect(res.content).toContain('Box.open')
    expect(res.source).toBe('semantic')
    expect(res.kind).toBe('method')
    expect(res.containerName).toBe('Box')
  })

  it('getHover：不在索引文件表里的 TS 文件查询时自动登记（语义档可用，不误回落）', async () => {
    const svc = await import('../src/main/code-index/service')
    // c.ts 不在 mock 文件表里 → ensureScriptFile 把它登记进 program，语义 hover 可用
    const res = svc.getHover(root, cPath, 2, 10)
    expect(res.word).toBe('solo')
    expect(res.content).not.toBeNull()
    expect(res.source).toBe('semantic')
    expect(res.content!.length).toBeGreaterThan(0)
  })

  it('getHover：空白处（无标识符）→ content null', async () => {
    const svc = await import('../src/main/code-index/service')
    const res = svc.getHover(root, bPath, 1, 0)
    expect(res.content).toBeNull()
    expect(res.source).toBeNull()
  })

  it('getCompletions：TS 语义条目 + 未保存文本 overlay + kind 归一化', async () => {
    const svc = await import('../src/main/code-index/service')
    setTsFileListProvider((r) => (r === root ? [aPath, bPath] : []))
    hoisted.files = [aPath, bPath]
    // 编辑器里未保存的新局部变量 + 成员前缀 b.op
    const overlay = `import { Box } from './a'\nfunction use(b: Box): void {\n  const unsavedLocal = 1\n  unsaved\n  b.op\n}\n`
    const discOff = overlay.indexOf('  unsaved\n') + '  unsaved'.length
    const before = overlay.slice(0, discOff)
    const line = before.split('\n').length
    const col = discOff - (before.lastIndexOf('\n') + 1)
    const res = svc.getCompletions(root, bPath, line, col, overlay)
    expect(res.source).toBe('semantic')
    const local = res.items.find((it) => it.label === 'unsavedLocal')
    expect(local).toBeTruthy()
    expect(local!.kind).toBe('constant')

    const memberOff = overlay.indexOf('  b.op\n') + '  b.op'.length
    const beforeM = overlay.slice(0, memberOff)
    const resM = svc.getCompletions(root, bPath, beforeM.split('\n').length, memberOff - (beforeM.lastIndexOf('\n') + 1), overlay)
    const open = resM.items.find((it) => it.label === 'open')
    expect(open).toBeTruthy()
    expect(open!.kind).toBe('method')
  })

  it('getCompletions：全局候选按前缀筛选（后段全局符号 Math 不再被 200 封顶丢掉）', async () => {
    const svc = await import('../src/main/code-index/service')
    const overlay = 'const x = Mat\n'
    const res = svc.getCompletions(root, bPath, 1, 13, overlay)
    expect(res.source).toBe('semantic')
    expect(res.items.some((i) => i.label === 'Math')).toBe(true)
    expect(res.items.some((i) => i.label === 'AbortController')).toBe(false)
  })

  it('getCompletionInfo：选中补全名返回 TS 语义签名；非 TS 返回 null', async () => {
    const svc = await import('../src/main/code-index/service')
    const overlay = `import { Box } from './a'\nfunction use(b: Box): void {\n  b.open()\n}\n`
    const res = svc.getCompletionInfo(root, bPath, 3, 5, 'open', overlay)
    expect(res.content).toContain('Box.open')
    const py = svc.getCompletionInfo(root, join(root, 'x.py'), 1, 0, 'make', 'import os\n')
    expect(py.content).toBeNull()
  })

  it('getCompletions：非 TS 系无前缀时 source=null（渲染端回落语言包源）', async () => {
    const svc = await import('../src/main/code-index/service')
    const py = join(root, 'x.py')
    const res = svc.getCompletions(root, py, 1, 0, 'import os\n')
    expect(res.source).toBeNull()
    expect(res.items).toEqual([])
  })

  it('getCompletions：非 TS 语法回落（当前文档局部标识符 + import/索引名字级）', async () => {
    const svc = await import('../src/main/code-index/service')
    const py = join(root, 'local.py')
    const text = 'def localHelper():\n    localVar = 1\n    return localVar\nloc'
    const res = svc.getCompletions(root, py, 4, 3, text)
    expect(res.source).toBe('syntax')
    const labels = res.items.map((i) => i.label)
    expect(labels).toContain('localHelper')
    expect(res.items.find((i) => i.label === 'localHelper')!.kind).toBe('function')
    expect(labels).toContain('localVar')
  })

  it('getDiagnostics：TS 语义/语法诊断 + overlay 生效 + 行列契约 + 非 TS 诚实降级', async () => {
    const svc = await import('../src/main/code-index/service')
    const cleanPath = join(root, 'diag-clean.ts')
    writeFileSync(cleanPath, 'export const ok = 1\n')
    hoisted.files = [aPath, bPath, cleanPath]
    const clean = svc.getDiagnostics(root, cleanPath)
    expect(clean.source).toBe('semantic')
    expect(clean.items).toEqual([])

    const overlay = "export const ok = 1\nconst bad: number = 'x'\n"
    const res = svc.getDiagnostics(root, cleanPath, overlay)
    expect(res.source).toBe('semantic')
    const item = res.items.find((it) => it.severity === 'error')
    expect(item).toBeTruthy()
    expect(item!.line).toBe(2)
    expect(item!.col).toBeGreaterThan(0)
    expect(item!.endLine).toBe(2)
    expect(item!.message).toContain('not assignable')
    expect(item!.code).toBe('2322')

    // overlay 用后即清：不带 text 再查回到盘文（无错）
    const after = svc.getDiagnostics(root, cleanPath)
    expect(after.items).toEqual([])

    // 非 TS 文件不冒充有诊断
    const py = svc.getDiagnostics(root, join(root, 'x.py'), 'print(1)\n')
    expect(py.source).toBeNull()
    expect(py.items).toEqual([])
  })
})

describe('ts-service: 诊断（第七刀）', () => {
  const ts = loadTsModuleFrom([resolve(__dirname, '../package.json')])
  const BAD_TS = "export const count: number = 'oops'\n"

  it('tsDiagnosticsWith：语法/语义错误带 severity/message/code/span；干净文件为空', () => {
    const badPath = join(root, 'bad-diag.ts')
    writeFileSync(badPath, BAD_TS)
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, badPath] })
    const spans = tsDiagnosticsWith(e, badPath)
    expect(spans.length).toBeGreaterThan(0)
    const err = spans.find((s) => s.code === '2322')
    expect(err).toBeTruthy()
    expect(err!.severity).toBe('error')
    expect(err!.message).toContain('not assignable')
    expect(BAD_TS.slice(err!.start, err!.start + err!.length)).toBe('count')
    expect(tsDiagnosticsWith(e, aPath)).toEqual([])
  })

  it('tsDiagnosticsWith：overlay 文本的诊断即时生效，clearOverlay 回落盘文', () => {
    const cleanPath = join(root, 'diag-entry-clean.ts')
    writeFileSync(cleanPath, 'export const ok = 1\n')
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [cleanPath] })
    expect(tsDiagnosticsWith(e, cleanPath)).toEqual([])
    e.setOverlay(cleanPath, "export const ok = 1\nconst bad: number = 'x'\n")
    const spans = tsDiagnosticsWith(e, cleanPath)
    expect(spans.some((s) => s.severity === 'error')).toBe(true)
    e.clearOverlay()
    expect(tsDiagnosticsWith(e, cleanPath)).toEqual([])
  })
})

describe('ts-service: 格式化 / 重命名 / 快速修复 / 自动导入（刀二）', () => {
  const ts = loadTsModuleFrom([resolve(__dirname, '../package.json')])

  function applyTsChanges(text: string, changes: { start: number; length: number; newText: string }[]): string {
    let out = text
    for (const c of [...changes].sort((a, b) => b.start - a.start)) {
      out = out.slice(0, c.start) + c.newText + out.slice(c.start + c.length)
    }
    return out
  }

  it('tsFormatWith：未格式化文本产出替换（tabSize/insertSpaces 生效）', () => {
    const fmtPath = join(root, 'fmt.ts')
    const src = 'export const x=1\nfunction f(a:number){return a}\n'
    writeFileSync(fmtPath, src)
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [fmtPath] })
    const changes = tsFormatWith(e, fmtPath, { tabSize: 4, insertSpaces: true })
    expect(changes.length).toBeGreaterThan(0)
    const out = applyTsChanges(src, changes)
    expect(out).toContain('export const x = 1')
    expect(out).toContain('a: number')
    expect(out).not.toContain('x=1')
  })

  it('tsRenameWith：跨文件只改 Box.open 绑定；非法标识符拒绝', () => {
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, bPath] })
    const off = offsetOf(A_TS, 'open')
    const res = tsRenameWith(e, aPath, off, 'close')
    expect(res.canRename).toBe(true)
    const files = new Set(res.locations.map((l) => resolve(l.fileName)))
    expect(files.has(resolve(aPath))).toBe(true)
    expect(files.has(resolve(bPath))).toBe(true)
    const bLocs = res.locations.filter((l) => resolve(l.fileName) === resolve(bPath))
    expect(bLocs.length).toBe(1)
    const renamedB = applyTsChanges(
      B_TS,
      bLocs.map((l) => ({ start: l.start, length: l.length, newText: `${l.prefixText ?? ''}close${l.suffixText ?? ''}` })),
    )
    expect(renamedB).toContain('b.close()')
    expect(renamedB).toContain('c.open()')
    const bad = tsRenameWith(e, aPath, off, 'class')
    expect(bad.canRename).toBe(false)
    expect(bad.reason).toBe('invalid-name')
  })

  it('tsCodeActionsWith：未解析名字 → 自动导入修复', () => {
    const fixPath = join(root, 'fixme.ts')
    const src = 'export function make(): Box {\n  return new Box()\n}\n'
    writeFileSync(fixPath, src)
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, fixPath] })
    const off = offsetOf(src, 'Box', 1)
    const actions = tsCodeActionsWith(e, fixPath, off)
    expect(actions.length).toBeGreaterThan(0)
    expect(actions.some((a) => /import/i.test(a.description))).toBe(true)
    const action = actions.find((a) => /import/i.test(a.description))!
    expect(action.changes.some((c) => resolve(c.fileName) === resolve(fixPath) && /from ['"]\.\/a['"]/.test(c.newText))).toBe(true)
  })

  it('tsCompletionInfoWith：自动导入条目的 source/data 回传产出 import 编辑', () => {
    const consumer = join(root, 'consumer.ts')
    const src = 'const b = Bo\n'
    writeFileSync(consumer, src)
    const e = createTsServiceWith(ts!, root, { scriptFileNames: [aPath, consumer] })
    const off = src.indexOf('Bo') + 'Bo'.length
    const items = tsCompletionWith(e, consumer, off)
    const box = items.find((it) => it.name === 'Box')
    expect(box).toBeTruthy()
    expect(box!.hasAction).toBe(true)
    const info = tsCompletionInfoWith(e, consumer, off, 'Box', box!.source, box!.data)
    expect(info).toBeTruthy()
    expect(info!.codeActions.length).toBeGreaterThan(0)
    const changes = info!.codeActions[0].changes
    expect(changes.some((c) => resolve(c.fileName) === resolve(consumer) && /import/.test(c.newText) && /\.\/a/.test(c.newText))).toBe(true)
  })
})

describe('service 刀二：格式化 / 重命名 / 快速修复 / 自动导入（mock DB + 真 TS 引擎）', () => {
  it('formatDocument / renameSymbol / getCodeActions / getCompletionInfo + 非 TS 降级', async () => {
    const svc = await import('../src/main/code-index/service')
    const fmtPath = join(root, 'svc-fmt.ts')
    const fmtSrc = 'export const y=2\n'
    writeFileSync(fmtPath, fmtSrc)
    setTsFileListProvider((r) => (r === root ? [aPath, bPath, fmtPath] : []))
    hoisted.files = [aPath, bPath, fmtPath]
    const fmt = svc.formatDocument(root, fmtPath)
    expect(fmt.source).toBe('semantic')
    expect(fmt.files.length).toBe(1)
    expect(fmt.files[0].path).toBe(fmtPath)
    expect(fmt.files[0].edits.length).toBeGreaterThan(0)
    expect(applyTextEditsToText(fmtSrc, fmt.files[0].edits)).toContain('export const y = 2')

    const ren = svc.renameSymbol(root, aPath, 2, 2, 'close')
    expect(ren.canRename).toBe(true)
    const paths = ren.files.map((f) => resolve(f.path))
    expect(paths).toContain(resolve(aPath))
    expect(paths).toContain(resolve(bPath))
    expect(svc.renameSymbol(root, aPath, 2, 2, '9bad').reason).toBe('invalid-name')
    expect(svc.renameSymbol(root, join(root, 'x.py'), 1, 0, 'y').reason).toBe('unsupported')

    const fixPath = join(root, 'svc-fixme.ts')
    const fixSrc = 'export function make(): Box {\n  return new Box()\n}\n'
    writeFileSync(fixPath, fixSrc)
    const consumer = join(root, 'svc-consumer.ts')
    const cSrc = 'const b = Bo\n'
    writeFileSync(consumer, cSrc)
    hoisted.files = [aPath, bPath, fmtPath, fixPath, consumer]
    setTsFileListProvider(() => [aPath, bPath, fmtPath, fixPath, consumer])
    const act = svc.getCodeActions(root, fixPath, 2, 14)
    expect(act.source).toBe('semantic')
    expect(act.actions.length).toBeGreaterThan(0)
    expect(act.actions[0].files.some((f) => f.path === fixPath)).toBe(true)

    const comp = svc.getCompletions(root, consumer, 1, 12, cSrc)
    const box = comp.items.find((it) => it.label === 'Box')
    expect(box).toBeTruthy()
    expect(box!.autoImport).toBe(true)
    const info = svc.getCompletionInfo(root, consumer, 1, 12, 'Box', cSrc, box!.source, box!.data)
    expect(info.imports && info.imports.length > 0).toBe(true)

    const py = svc.formatDocument(root, join(root, 'x.py'), 'x=1\n')
    expect(py.source).toBeNull()
    expect(py.files).toEqual([])
  })
})
