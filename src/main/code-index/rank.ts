// ── 代码符号索引：纯排序逻辑（2026-12-31 第一刀）──
//
// 从 service.ts 抽出的可单测层：同文件遮蔽排序 + import 定向排序。无 fs、
// 无 DB——vitest 直测（tests/code-index-resolver.test.ts）。
//
// 语义：
// - rankSameFileSymbols：容器行范围覆盖光标的声明最优（enclosing scope），
//   其次光标之前的（就近向上），最后之后的（JS 函数提升场景）；
// - rankPoolByImport：TS 相对路径按解析后的绝对路径前缀匹配；Java 按 FQN
//   路径后缀；Python 点分模块路径；Rust :: 路径；定向不中按 kind 权重兜底。

import { dirname, resolve, sep } from 'node:path'
import type { CodeIndexLang } from '../../shared/types/code-index'

export const KIND_WEIGHT: Record<string, number> = {
  class: 0,
  interface: 0,
  enum: 1,
  type: 2,
  function: 3,
  method: 4,
  module: 5,
  property: 6,
  variable: 7,
}

export interface RankableSymbol {
  name: string
  kind: string
  line: number
  endLine: number | null
  container: number
}

/** 同文件同名声明的排序（跳转定义的第一优先池）。
 *
 * 排序语义：① 容器链覆盖光标（声明在光标所在作用域内）的候选最优先，
 * 容器越深越近（遮蔽解析：最近作用域赢）；② 同级按「距光标行距离」——
 * 就近向上（光标外点击类外代码时，模块函数比类方法近）；③ 再按行号。 */
export function rankSameFileSymbols<T extends RankableSymbol>(symbols: T[], cursorLine: number): T[] {
  const encloses = (s: T): boolean => {
    const endL = s.endLine ?? s.line
    return (s.kind === 'class' || s.kind === 'interface' || s.kind === 'enum' || s.kind === 'module') && s.line <= cursorLine && cursorLine <= endL
  }
  const containerCoverDepth = (s: T): number => {
    let depth = 0
    let idx = s.container
    const guard = new Set<number>()
    while (idx >= 0 && idx < symbols.length && !guard.has(idx) && depth <= 20) {
      guard.add(idx)
      if (encloses(symbols[idx])) depth++
      idx = symbols[idx].container
    }
    return depth
  }
  const rank = (s: T): number => {
    const d = containerCoverDepth(s)
    if (d > 0) return -d // 作用域内声明（深度大者优先，负数排前）
    if (s.line <= cursorLine) return 100
    return 200 // 光标之后（提升场景兜底）
  }
  return [...symbols].sort((a, b) => rank(a) - rank(b) || Math.abs(a.line - cursorLine) - Math.abs(b.line - cursorLine) || a.line - b.line)
}

export interface PoolRow {
  path: string
  kind: string
  line: number
}

/** 测试文件路径判定（explore 排序降权用）：目录段 __tests__/test/tests/spec/specs/
 *  e2e/fixtures，或文件名 test_* / *_test.* / *.test.* / *.spec.* / *Test.java 等。
 *  纯字符串、无 fs——生产定义不该被同名测试桩/覆盖挤掉。 */
export function isTestPath(path: string): boolean {
  const p = path.replace(/\\/g, '/').toLowerCase()
  if (/(^|\/)(__tests__|tests?|specs?|e2e|fixtures?)(\/|$)/.test(p)) return true
  const base = p.slice(p.lastIndexOf('/') + 1)
  return (
    /^test_[^/]+$/.test(base) ||
    /_test\./.test(base) ||
    /\.(test|spec)\./.test(base) ||
    /(^|_)tests?\.(py|js|jsx|ts|tsx|mjs|cjs)$/.test(base) ||
    /(test|tests|spec|it)\.(java|kt|kts|scala|cs)$/.test(base)
  )
}

/** import 命中的候选池排序：语言定向（TS 相对路径解析 / Java FQN 路径后缀 /
 *  Python 点分模块路径），定向不中的按 kind/路径次序兜底。泛型保持行类型的
 *  附加字段（DB 行的 col/name/containerName…）在排序后不丢。 */
export function rankPoolByImport<T extends PoolRow>(pool: T[], source: string | null, lang: CodeIndexLang, fromPath: string, root: string): T[] {
  let expectedSuffixes: string[] = []
  if (source) {
    if ((lang === 'typescript' || lang === 'tsx' || lang === 'javascript') && (source.startsWith('.') || source.startsWith('/'))) {
      const base = resolve(dirname(fromPath), source)
      const exts = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
      expectedSuffixes = [base, ...exts.map((e) => base + e), ...exts.map((e) => `${base}/index${e}`)]
    } else if (lang === 'java') {
      expectedSuffixes = [`${source.replace(/\./g, '/')}.java`]
    } else if (lang === 'python') {
      const base = source.replace(/\./g, '/')
      expectedSuffixes = [`${base}.py`, `${base}/__init__.py`]
    } else if (lang === 'go') {
      // Go import 路径不落盘映射（module path ≠ 目录树），降级名字级
      expectedSuffixes = []
    } else if (lang === 'rust') {
      const base = source.split('::').join('/')
      expectedSuffixes = [`${base}.rs`, `${base}/mod.rs`]
    } else if (lang === 'cpp') {
      expectedSuffixes = [source]
    }
  }
  const matchScore = (c: T): number => {
    for (let i = 0; i < expectedSuffixes.length; i++) {
      const suffix = expectedSuffixes[i]
      if (c.path === suffix || c.path.endsWith(sep + suffix) || c.path === resolve(root, suffix)) return i
    }
    return 99
  }
  return [...pool].sort(
    (a, b) => matchScore(a) - matchScore(b) || (KIND_WEIGHT[a.kind] ?? 9) - (KIND_WEIGHT[b.kind] ?? 9) || a.path.localeCompare(b.path) || a.line - b.line,
  )
}
