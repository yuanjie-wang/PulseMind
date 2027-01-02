// ── 代码符号索引：解析器纯逻辑（2026-12-31 第一刀）──
//
// rank.ts 的排序函数 + extract→rank 组合场景（遮蔽/就近向上/import 定向）。
// 无 fs、无 DB——service.ts 的端到端（真库真文件）在
// scripts/probe-code-index-db.mjs（better-sqlite3 是 Electron ABI，vitest
// 进不了 store 层，房规：DB 链路走探针）。

import { describe, expect, it } from 'vitest'
import { parserFor } from '../src/main/code-index/langs'
import { extractFile } from '../src/main/code-index/extract'
import { KIND_WEIGHT, isTestPath, rankSameFileSymbols, rankPoolByImport, type PoolRow } from '../src/main/code-index/rank'

const symbolsOf = (lang: Parameters<typeof extractFile>[0], text: string) => {
  const tree = parserFor(lang).parse(text)
  return extractFile(lang, text, tree).symbols
}

describe('rankSameFileSymbols', () => {
  it('遮蔽：外层类内声明的局部同名优先于类外函数', () => {
    const syms = [
      { name: 'save', kind: 'function', line: 1, endLine: 2, container: -1 }, // 模块级 save
      { name: 'Repo', kind: 'class', line: 4, endLine: 10, container: -1 },
      { name: 'save', kind: 'method', line: 6, endLine: 7, container: 1 }, // 类方法 save
    ]
    const ranked = rankSameFileSymbols(syms, 7) // 光标在类内方法里
    expect(ranked[0].container).toBe(1) // 类方法（enclosing container）第一
  })

  it('就近向上：光标之前的声明优先于之后的', () => {
    const syms = [
      { name: 'dup', kind: 'function', line: 8, endLine: 9, container: -1 },
      { name: 'dup', kind: 'function', line: 2, endLine: 3, container: -1 },
    ]
    const ranked = rankSameFileSymbols(syms, 5)
    expect(ranked[0].line).toBe(2)
  })

  it('声明在光标之后（JS 提升）排最后但不丢', () => {
    const syms = [{ name: 'hoist', kind: 'function', line: 9, endLine: 10, container: -1 }]
    const ranked = rankSameFileSymbols(syms, 2)
    expect(ranked).toHaveLength(1) // 不丢弃，仍是候选
  })
})

describe('rankPoolByImport（import 定向排序）', () => {
  const root = '/proj'

  it('TS 相对导入：解析后的绝对路径前缀匹配置顶', () => {
    const fromPath = '/proj/src/a/use.ts'
    const pool: PoolRow[] = [
      { path: '/proj/src/other/same.ts', kind: 'function', line: 1 },
      { path: '/proj/src/a/tool.ts', kind: 'function', line: 3 }, // import './tool' 的目标
      { path: '/proj/src/a/tool.js', kind: 'function', line: 5 },
    ]
    const ranked = rankPoolByImport(pool, './tool', 'typescript', fromPath, root)
    expect(ranked[0].path).toBe('/proj/src/a/tool.ts') // 先精确 .ts
    expect(ranked[1].path).toBe('/proj/src/a/tool.js') // 次扩展名候选
  })

  it('TS index 解析：./tool → tool/index.ts', () => {
    const fromPath = '/proj/src/a/use.ts'
    const pool: PoolRow[] = [{ path: '/proj/src/a/tool/index.ts', kind: 'class', line: 1 }]
    const ranked = rankPoolByImport(pool, './tool', 'typescript', fromPath, root)
    expect(ranked[0].path).toBe('/proj/src/a/tool/index.ts')
  })

  it('Java FQN：com.x.y.Foo → com/x/y/Foo.java 后缀', () => {
    const pool: PoolRow[] = [
      { path: '/proj/src/com/other/Foo.java', kind: 'class', line: 1 },
      { path: '/proj/src/com/x/y/Foo.java', kind: 'class', line: 8 },
    ]
    const ranked = rankPoolByImport(pool, 'com.x.y.Foo', 'java', '/proj/src/A.java', root)
    expect(ranked[0].path).toBe('/proj/src/com/x/y/Foo.java')
  })

  it('Python 模块路径：from pkg.mod import X → pkg/mod.py', () => {
    const pool: PoolRow[] = [
      { path: '/proj/pkg/other.py', kind: 'function', line: 1 },
      { path: '/proj/pkg/mod.py', kind: 'function', line: 4 },
    ]
    const ranked = rankPoolByImport(pool, 'pkg.mod', 'python', '/proj/main.py', root)
    expect(ranked[0].path).toBe('/proj/pkg/mod.py')
  })

  it('无定向信息（Go/裸包名）时按 kind 权重与路径兜底', () => {
    const pool: PoolRow[] = [
      { path: '/proj/b/var.ts', kind: 'variable', line: 1 },
      { path: '/proj/a/cls.ts', kind: 'class', line: 1 },
    ]
    const ranked = rankPoolByImport(pool, null, 'go', '/proj/main.go', root)
    expect(ranked[0].path).toBe('/proj/a/cls.ts') // class 权重 0 < variable 7
  })
})

describe('isTestPath（explore 测试降权）', () => {
  it('目录段与文件名口径：tests/__tests__/spec/fixtures/test_*/_test.*/*.test.*/*Test.java', () => {
    for (const p of [
      'tests/test_agent.py',
      'src/__tests__/agent.ts',
      'pkg/spec/agent.ts',
      'src/agent.test.ts',
      'src/agent.spec.tsx',
      'src/agent_test.go',
      'test_agent.py',
      'src/AgentTest.java',
      'e2e/agent.ts',
      'fixtures/agent.ts',
    ]) {
      expect(isTestPath(p), p).toBe(true)
    }
    for (const p of ['src/agent.ts', 'src/agent.tsx', 'app/models/testable.py', 'src/attest.ts', 'src/latest.ts', 'src/testing-utils.ts']) {
      expect(isTestPath(p), p).toBe(false)
    }
  })
})

describe('extract → 同文件解析组合场景（service 第一优先池的素材）', () => {
  const TS_SRC = `class Repo {
  save() { return 1 }
}
function save() { return 2 }
const x = save()
`

  it('类内点击 save → 类方法第一；类外点击 → 模块函数第一', () => {
    const syms = symbolsOf('typescript', TS_SRC)
    const inside = rankSameFileSymbols(
      syms.filter((s) => s.name === 'save'),
      2,
    )
    expect(inside[0].kind).toBe('method') // 光标在类内（line 2）
    const outside = rankSameFileSymbols(
      syms.filter((s) => s.name === 'save'),
      5,
    )
    expect(outside[0].kind).toBe('function') // 光标在类外（line 5）
  })

  it('KIND_WEIGHT 排序面：class < interface < function < method < variable', () => {
    expect(KIND_WEIGHT['class']).toBeLessThan(KIND_WEIGHT['function'])
    expect(KIND_WEIGHT['function']).toBeLessThan(KIND_WEIGHT['method'])
    expect(KIND_WEIGHT['method']).toBeLessThan(KIND_WEIGHT['variable'])
  })
})
