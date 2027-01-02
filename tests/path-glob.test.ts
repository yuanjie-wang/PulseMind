// ── 路径 glob（2027-01-01 第七刀：code_index 的 include/exclude；2027-01-02 收紧锚定项目根）──
//
// 两个消费方（store 的 SQLite GLOB 过滤 / service 的 references/explore 过滤）共用
// 同一份归一与匹配规则。纯函数直测；SQL GLOB 侧的等价性由 probe-code-index-db
// 的 include/exclude 用例在真库上验。

import { describe, expect, it } from 'vitest'
import {
  globMatches,
  globToSql,
  globToSqlList,
  matchesGlobs,
  normalizeGlob,
  parseGlobList,
  rootRelativePath,
} from '../src/main/code-index/path-glob'

describe('path-glob (code_index include/exclude)', () => {
  it('normalizeGlob：去空白与 ./；无通配符且不像文件名 → 目录前缀', () => {
    expect(normalizeGlob('  ./src ')).toBe('src/**')
    expect(normalizeGlob('tests')).toBe('tests/**')
    expect(normalizeGlob('.github')).toBe('.github/**')
    expect(normalizeGlob('foo.ts')).toBe('foo.ts')
    expect(normalizeGlob('*.test.*')).toBe('*.test.*')
    expect(normalizeGlob('   ')).toBeNull()
  })

  it('parseGlobList：逗号分隔、去重、丢空；非串/空串 = 空列表', () => {
    expect(parseGlobList('src/**, tests, ,src/**')).toEqual(['src/**', 'tests/**'])
    expect(parseGlobList('')).toEqual([])
    expect(parseGlobList(undefined)).toEqual([])
    expect(parseGlobList(null)).toEqual([])
  })

  it('rootRelativePath：绝对路径 → 项目根相对，正反斜杠都归一', () => {
    expect(rootRelativePath('/a/b/PulseMind', '/a/b/PulseMind/src/main/x.ts')).toBe('src/main/x.ts')
    expect(rootRelativePath('/a/b/PulseMind/', '/a/b/PulseMind/src/main/x.ts')).toBe('src/main/x.ts')
    expect(rootRelativePath('C:\\repo', 'C:\\repo\\src\\x.ts')).toBe('src/x.ts')
    expect(rootRelativePath('/a/b/PulseMind', '/a/b/PulseMind/tests/x.ts')).toBe('tests/x.ts')
  })

  it('globMatches：锚定项目根（gateway/** 不命中 tests/gateway）、大小写不敏感、**/ 零或多目录、? 单字符', () => {
    expect(globMatches('src/main/x.ts', 'src/**')).toBe(true)
    expect(globMatches('tests/foo.test.ts', '*.test.*')).toBe(true)
    expect(globMatches('tests/x.ts', 'tests/**')).toBe(true)
    expect(globMatches('tests-helpers/x.ts', 'tests/**')).toBe(false)
    expect(globMatches('other/src/x.ts', 'src/**')).toBe(false)
    expect(globMatches('src/main/x.ts', 'src/**')).toBe(true)
    // 收紧：根锚定，嵌套同名目录不命中
    expect(globMatches('tests/gateway/x.ts', 'gateway/**')).toBe(false)
    expect(globMatches('gateway/x.ts', 'gateway/**')).toBe(true)
    expect(globMatches('gateway/deep/x.ts', 'gateway/**')).toBe(true)
    expect(globMatches('any/gateway/x.ts', '**/gateway/**')).toBe(true)
    expect(globMatches('gateway/x.ts', '**/gateway/**')).toBe(true)
    // `**/` 零个目录
    expect(globMatches('src/x.ts', 'src/**/x.ts')).toBe(true)
    expect(globMatches('src/deep/x.ts', 'src/**/x.ts')).toBe(true)
    expect(globMatches('x.spec.ts', 'x.?pec.ts')).toBe(true)
    expect(globMatches('src/x.spec.ts', 'x.?pec.ts')).toBe(false)
    // 正则元字符按字面匹配
    expect(globMatches('x.spec.ts', 'x.spec.ts')).toBe(true)
    expect(globMatches('xxspec.ts', 'x.spec.ts')).toBe(false)
    // Tests 目录大小写不敏感
    expect(globMatches('Tests/foo.test.ts', '*.test.*')).toBe(true)
  })

  it('matchesGlobs：include 空 = 不过滤；exclude 优先于 include；路径按根相对', () => {
    expect(matchesGlobs('tests/x.ts', [], [])).toBe(true)
    expect(matchesGlobs('tests/x.ts', ['src/**'], [])).toBe(false)
    expect(matchesGlobs('src/x.test.ts', ['src/**'], ['*.test.*'])).toBe(false)
    expect(matchesGlobs('src/x.ts', ['src/**', 'tests/**'], ['scripts/**'])).toBe(true)
    expect(matchesGlobs('tests/x.ts', ['src/**', 'tests/**'], [])).toBe(true)
    expect(matchesGlobs('tests/gateway/x.ts', ['gateway/**'], [])).toBe(false)
    expect(matchesGlobs('tests/gateway/x.ts', ['**/gateway/**'], [])).toBe(true)
  })

  it('globToSql / globToSqlList：根相对、整体小写、**/ 产出零目录与多目录分支', () => {
    expect(globToSql('src/**')).toBe('src/*')
    expect(globToSql('*.Test.*')).toBe('*.test.*')
    expect(globToSql('**/x.ts')).toBe('*/x.ts')
    expect(globToSql('Tests/**')).toBe('tests/*')
    expect(globToSqlList('src/**')).toEqual(['src/*'])
    expect(globToSqlList('**/x.ts')).toEqual(['x.ts', '*/x.ts'])
    expect(globToSqlList('src/**/x.ts')).toEqual(['src/x.ts', 'src/*/x.ts'])
  })
})
