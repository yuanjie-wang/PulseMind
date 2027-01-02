import { describe, it, expect } from 'vitest'
import { createImportResolver, resolveImportFiles } from '../src/main/code-index/resolve'

// ── 跨文件边解析：纯 import → 候选文件路径（2026-12-31 第四刀）──
// 只测路径映射规则本身；「候选文件里唯一同名符号」的裁决在 service.ts（探针覆盖）。

describe('resolveImportFiles：纯路径解析', () => {
  it('TS 相对路径按扩展名补全（./tool → tool.ts）', () => {
    const files = ['/p/src/tool.ts', '/p/src/use.ts', '/p/src/util/index.ts']
    expect(resolveImportFiles({ name: 'toolRun', source: './tool' }, 'typescript', '/p/src/use.ts', files)).toEqual(['/p/src/tool.ts'])
  })

  it('TS 目录 index 与 ESM 风格 .js → .ts 映射', () => {
    const files = ['/p/src/util/index.ts', '/p/src/tool.ts']
    expect(resolveImportFiles({ name: 'u', source: './util' }, 'typescript', '/p/src/use.ts', files)).toEqual(['/p/src/util/index.ts'])
    expect(resolveImportFiles({ name: 'toolRun', source: './tool.js' }, 'typescript', '/p/src/use.ts', files)).toEqual(['/p/src/tool.ts'])
  })

  it('TS 包名 / 路径别名不解析（依赖不在索引）', () => {
    const files = ['/p/src/tool.ts']
    expect(resolveImportFiles({ name: 'x', source: 'react' }, 'tsx', '/p/src/use.tsx', files)).toEqual([])
    expect(resolveImportFiles({ name: 'x', source: '@/tool' }, 'typescript', '/p/src/use.ts', files)).toEqual([])
  })

  it('Java FQN → 任意 source root 下后缀匹配', () => {
    const files = ['/p/src/com/x/y/Foo.java', '/p/com/x/y/Bar.java', '/p/src/Main.java']
    expect(resolveImportFiles({ name: 'Foo', source: 'com.x.y.Foo' }, 'java', '/p/src/Main.java', files)).toEqual(['/p/src/com/x/y/Foo.java'])
    expect(resolveImportFiles({ name: 'Bar', source: 'com.x.y.Bar' }, 'java', '/p/src/Main.java', files)).toEqual(['/p/com/x/y/Bar.java'])
  })

  it('Python 绝对模块：同目录优先，随后任意后缀（src/helpers.py 也能命中）', () => {
    const files = ['/p/lib/helpers.py', '/p/src/helpers.py', '/p/src/main.py']
    const hits = resolveImportFiles({ name: 'make', source: 'helpers' }, 'python', '/p/src/main.py', files)
    expect(hits[0]).toBe('/p/src/helpers.py')
    expect(hits).toContain('/p/lib/helpers.py')
  })

  it('Python 相对导入按前导点定基准目录', () => {
    const files = ['/p/pkg/b.py', '/p/pkg/__init__.py', '/p/pkg/sub/__init__.py', '/p/pkg/sub/c.py']
    expect(resolveImportFiles({ name: 'x', source: '.b' }, 'python', '/p/pkg/sub/c.py', files)).toEqual([])
    expect(resolveImportFiles({ name: 'x', source: '..b' }, 'python', '/p/pkg/sub/c.py', files)).toEqual(['/p/pkg/b.py'])
    expect(resolveImportFiles({ name: 'x', source: '.' }, 'python', '/p/pkg/sub/c.py', files)).toEqual(['/p/pkg/sub/__init__.py'])
  })

  it('Rust crate::foo::Bar 末段是 item 名 → 文件不带它', () => {
    const files = ['/p/src/foo.rs', '/p/src/bar/mod.rs']
    expect(resolveImportFiles({ name: 'Bar', source: 'crate::foo::Bar' }, 'rust', '/p/src/main.rs', files)).toEqual(['/p/src/foo.rs'])
    expect(resolveImportFiles({ name: 'baz', source: 'crate::bar' }, 'rust', '/p/src/main.rs', files)).toEqual(['/p/src/bar/mod.rs'])
  })

  it('C++ include 按后缀匹配；Go module path 不解析（名字级）', () => {
    const files = ['/p/src/utils/helper.h', '/p/src/main.cpp']
    expect(resolveImportFiles({ name: 'helper', source: 'utils/helper.h' }, 'cpp', '/p/src/main.cpp', files)).toEqual(['/p/src/utils/helper.h'])
    expect(resolveImportFiles({ name: 'pkg', source: 'example.com/mod/pkg' }, 'go', '/p/main.go', files)).toEqual([])
  })
})

describe('createImportResolver：一次建索引 + 结果缓存（大项目性能修复）', () => {
  it('批量解析与单次 resolveImportFiles 结果一致（TS/Python/Java/Rust/C++）', () => {
    const tsFiles = ['/p/src/tool.ts', '/p/src/use.ts', '/p/src/util/index.ts']
    const pyFiles = ['/p/lib/helpers.py', '/p/src/helpers.py', '/p/src/main.py']
    const javaFiles = ['/p/src/com/x/y/Foo.java', '/p/com/x/y/Bar.java', '/p/src/Main.java']
    const rsFiles = ['/p/src/foo.rs', '/p/src/bar/mod.rs', '/p/src/main.rs']
    const cppFiles = ['/p/src/utils/helper.h', '/p/src/main.cpp']
    const cases: Array<[Parameters<typeof resolveImportFiles>[0], Parameters<typeof resolveImportFiles>[1], string, string[]]> = [
      [{ name: 'toolRun', source: './tool.js' }, 'typescript', '/p/src/use.ts', tsFiles],
      [{ name: 'u', source: './util' }, 'typescript', '/p/src/use.ts', tsFiles],
      [{ name: 'make', source: 'helpers' }, 'python', '/p/src/main.py', pyFiles],
      [{ name: 'x', source: '..b' }, 'python', '/p/pkg/sub/c.py', ['/p/pkg/b.py', '/p/pkg/sub/__init__.py']],
      [{ name: 'Foo', source: 'com.x.y.Foo' }, 'java', '/p/src/Main.java', javaFiles],
      [{ name: 'Bar', source: 'crate::foo::Bar' }, 'rust', '/p/src/main.rs', rsFiles],
      [{ name: 'helper', source: 'utils/helper.h' }, 'cpp', '/p/src/main.cpp', cppFiles],
      [{ name: 'x', source: 'react' }, 'tsx', '/p/src/use.tsx', tsFiles],
    ]
    for (const [imp, lang, fromPath, files] of cases) {
      const resolver = createImportResolver(files)
      const batch = resolver.resolve(imp, lang, fromPath)
      expect(batch).toEqual(resolveImportFiles(imp, lang, fromPath, files))
    }
  })

  it('同一 (lang, fromPath, source) 复用缓存结果；不同 path 各自解析', () => {
    const files = ['/p/a/tool.ts', '/p/b/tool.ts', '/p/a/use.ts', '/p/b/use.ts']
    const resolver = createImportResolver(files)
    const imp = { name: 'x', source: './tool' }
    const first = resolver.resolve(imp, 'typescript', '/p/a/use.ts')
    expect(first).toEqual(['/p/a/tool.ts'])
    // 第二次同参数走缓存（同数组引用，不再扫 allFiles）
    expect(resolver.resolve(imp, 'typescript', '/p/a/use.ts')).toBe(first)
    expect(resolver.resolve(imp, 'typescript', '/p/b/use.ts')).toEqual(['/p/b/tool.ts'])
  })

  it('basename 倒排选对同名不同目录的候选（保持 allFiles 顺序）', () => {
    const files = ['/p/com/x/y/Bar.java', '/p/src/com/x/y/Foo.java', '/p/other/Foo.java', '/p/src/Main.java']
    const resolver = createImportResolver(files)
    expect(resolver.resolve({ name: 'Bar', source: 'com.x.y.Bar' }, 'java', '/p/src/Main.java')).toEqual(['/p/com/x/y/Bar.java'])
    // 同名文件按 allFiles 顺序返回（与旧线性扫描一致）
    const py = ['/p/b/helpers.py', '/p/a/helpers.py', '/p/src/main.py']
    const r2 = createImportResolver(py)
    const hits = r2.resolve({ name: 'make', source: 'helpers' }, 'python', '/p/src/main.py')
    expect(hits).toEqual(['/p/b/helpers.py', '/p/a/helpers.py'])
  })
})
