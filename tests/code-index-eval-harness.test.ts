import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(__dirname, '..')
const read = (rel: string) => readFileSync(join(root, rel), 'utf-8')

describe('code_index eval harness wiring (gap ⑥)', () => {
  it('script: temp-HOME sandbox + real DB init + bundled Electron-node recipe', () => {
    const s = read('scripts/eval-code-index.mjs')
    expect(s).toContain('function guardHome(dataDir)')
    expect(s).toContain('PM_HOME is not set')
    expect(s).toContain('guardHome(DATA_DIR)')
    expect(s).toContain('HOME: home')
    expect(s).toContain('initializeDatabase()')
    expect(s).toContain('ensureDataDir()')
    expect(s).toContain('ELECTRON_RUN_AS_NODE')
    expect(s).toContain('mkdtempSync')
    expect(s).toContain("rmSync(work, { recursive: true, force: true })")
  })

  it('script: fixture tasks cover expected facts, baseline is rg + full reads, gates compare recall and size', () => {
    const s = read('scripts/eval-code-index.mjs')
    for (const id of ['session-refresh', 'session-refresh-zh', 'order-pricing', 'order-cache', 'auth-header', 'retry-constant']) {
      expect(s).toContain(`id: '${id}'`)
    }
    expect(s).toContain('expectedFiles:')
    expect(s).toContain('expectedSymbols:')
    expect(s).toContain('grep:')
    expect(s).toContain('rgBin,')
    expect(s).toContain("'-n', '--no-heading'")
    expect(s).toContain('baselineMaxFiles')
    expect(s).toContain('formatNumberedFile')
    expect(s).toContain('--project')
    expect(s).toContain('--tasks')
    expect(s).toContain('--json')
    expect(s).toContain('gateFailures')
    expect(s).toContain('explore missed files')
    expect(s).toContain('explore is not smaller than baseline')
    expect(s).toContain('PASS — all explore tasks covered expected facts')
  })

  it('metrics module: explore and baseline measurements stay pure and testable', () => {
    const m = read('src/main/code-index/eval-metrics.ts')
    expect(m).toContain('export function measureExplore')
    expect(m).toContain('export function measureBaseline')
    expect(m).toContain('export function evaluateCoverage')
    expect(m).toContain('export function renderExploreText')
    expect(m).toContain('estimateTokens')
    expect(m).not.toContain("from 'node:fs'")
    expect(m).not.toContain("from 'better-sqlite3'")
  })
})
