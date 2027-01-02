import { describe, expect, it } from 'vitest'
import {
  containsSymbol,
  estimateTokens,
  evaluateCoverage,
  measureBaseline,
  measureExplore,
  pathMatchesExpected,
  renderExploreText,
  type CodeIndexEvalTask,
} from '../src/main/code-index/eval-metrics'
import type { CodeGraphResult } from '../src/shared/types/code-graph'

const task: CodeIndexEvalTask = {
  id: 'session-refresh',
  query: 'session token refresh retry',
  expectedFiles: ['src/auth/session.ts', 'src/utils/retry.ts'],
  expectedSymbols: ['refreshSession', 'withRetry'],
  grep: ['refreshSession', 'withRetry'],
}

describe('code_index eval metrics (gap ⑥ harness)', () => {
  it('path matches repo-relative expected suffix and normalizes slashes', () => {
    expect(pathMatchesExpected('/tmp/proj/src/auth/session.ts', 'src/auth/session.ts')).toBe(true)
    expect(pathMatchesExpected('src\\auth\\session.ts', './src/auth/session.ts')).toBe(true)
    expect(pathMatchesExpected('/tmp/proj/src/auth/session-extra.ts', 'src/auth/session.ts')).toBe(false)
    expect(pathMatchesExpected('/tmp/proj/src/auth/session.ts', 'auth/session.ts')).toBe(true)
  })

  it('symbol matching respects identifier boundaries and $', () => {
    expect(containsSymbol('export function refreshSession(x) {}', 'refreshSession')).toBe(true)
    expect(containsSymbol('refreshSessionV2()', 'refreshSession')).toBe(false)
    expect(containsSymbol('openFile()', 'open')).toBe(false)
    expect(containsSymbol('this.open()', 'open')).toBe(true)
    expect(containsSymbol('const $foo = 1', '$foo')).toBe(true)
    expect(containsSymbol('const x$foo = 1', '$foo')).toBe(false)
    expect(containsSymbol('a.b', '')).toBe(false)
  })

  it('coverage reports hits/misses and recall fractions', () => {
    const cov = evaluateCoverage(
      { paths: ['/p/src/auth/session.ts'], symbols: ['refreshSession'], text: 'withRetry(x)' },
      task,
    )
    expect(cov.filesHit).toEqual(['src/auth/session.ts'])
    expect(cov.filesMissed).toEqual(['src/utils/retry.ts'])
    expect(cov.symbolsHit).toEqual(['refreshSession', 'withRetry'])
    expect(cov.fileRecall).toBe(0.5)
    expect(cov.symbolRecall).toBe(1)
    const empty = evaluateCoverage({ paths: [], text: '' }, { expectedFiles: [], expectedSymbols: [] })
    expect(empty.fileRecall).toBe(1)
    expect(empty.symbolRecall).toBe(1)
  })

  it('explore measurement renders line-numbered blocks + links + dependents and counts chars', () => {
    const result: CodeGraphResult = {
      action: 'explore',
      symbol: 'session token refresh retry',
      total: 2,
      indexState: 'ready',
      rows: [],
      note: 'note here',
      explore: {
        files: [
          {
            path: '/p/src/auth/session.ts',
            lang: 'typescript',
            symbols: ['refreshSession'],
            totalLines: 10,
            blocks: [{ startLine: 3, endLine: 4, text: 'export function refreshSession() {\n  return withRetry()\n}' }],
          },
        ],
        links: [
          {
            from: 'refreshSession',
            fromContainer: null,
            fromPath: '/p/src/auth/session.ts',
            fromLine: 3,
            to: 'withRetry',
            relation: 'calls',
            path: '/p/src/utils/retry.ts',
            line: 2,
            resolved: true,
          },
        ],
        dependents: [{ name: 'refreshSession', count: 1, callers: ['requireAuth'] }],
      },
    }
    const text = renderExploreText(result)
    expect(text).toContain('explore `session token refresh retry` — 1 file(s), 2 symbol(s):')
    expect(text).toContain('── /p/src/auth/session.ts:3-4  [refreshSession]')
    expect(text).toContain('3\texport function refreshSession() {')
    expect(text).toContain('4\t  return withRetry()')
    expect(text).toContain('Links among shown symbols:')
    expect(text).toContain('calls\trefreshSession -> withRetry\t/p/src/auth/session.ts:3')
    expect(text).toContain('Dependents:')
    expect(text).toContain('refreshSession: 1 caller(s) — requireAuth')
    expect(text).toContain('note here')

    const m = measureExplore(task, result, 12)
    expect(m.mode).toBe('explore')
    expect(m.ops).toBe(1)
    expect(m.chars).toBe(text.length)
    expect(m.estTokens).toBe(Math.ceil(text.length / 4))
    expect(m.fileCount).toBe(1)
    expect(m.blockCount).toBe(1)
    expect(m.symbolCount).toBe(1)
    // 文件只命中 1/2；withRetry 在 block 文本里出现
    expect(m.coverage.fileRecall).toBe(0.5)
    expect(m.coverage.symbolRecall).toBe(1)
  })

  it('empty explore renders honest no-match line and zero counts', () => {
    const empty: CodeGraphResult = { action: 'explore', symbol: 'zzz', total: 0, indexState: 'ready', rows: [] }
    const text = renderExploreText(empty)
    expect(text).toContain('No indexed source matched')
    const m = measureExplore(task, empty, 1)
    expect(m.chars).toBe(text.length)
    expect(m.lines).toBe(text.split('\n').length)
    expect(m.fileCount).toBe(0)
    expect(m.coverage.fileRecall).toBe(0)
    expect(m.coverage.symbolRecall).toBe(0)
  })

  it('baseline counts rg output + full file reads, ops = 1 + read count', () => {
    const rgText = 'src/auth/session.ts:3:export function refreshSession() {\n'
    const readText = '3\texport function refreshSession() {\n4\t  return withRetry()\n'
    const m = measureBaseline(task, {
      rgText,
      matchedFiles: ['src/auth/session.ts', 'src/utils/retry.ts'],
      readFiles: [{ path: 'src/auth/session.ts', text: readText }],
      elapsedMs: 20,
    })
    expect(m.mode).toBe('baseline')
    expect(m.ops).toBe(2)
    expect(m.fileCount).toBe(2)
    expect(m.coverage.fileRecall).toBe(1)
    expect(m.coverage.symbolRecall).toBe(1)
    expect(m.chars).toBe(rgText.length + readText.length)
    expect(m.estTokens).toBe(Math.ceil((rgText.length + readText.length) / 4))
    expect(estimateTokens(-5)).toBe(0)
  })
})
