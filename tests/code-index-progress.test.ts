import { describe, expect, it } from 'vitest'
import { formatScanProgress, INDEX_REBUILD_RETRY_HINT, indexBuildingNote } from '../src/main/code-index/progress-note'

describe('code_index scanning progress note (2027-01-02)', () => {
  it('formats walking / scanning / resolving progress with concrete counts', () => {
    expect(formatScanProgress({ scanPhase: 'walking', filesDone: 0, filesTotal: 0 })).toBe('walking workspace files')
    expect(formatScanProgress({ scanPhase: 'scanning', filesDone: 123, filesTotal: 1783 })).toBe('scanning 123/1783 files (7%)')
    expect(formatScanProgress({ scanPhase: 'scanning', filesDone: 1783, filesTotal: 1783 })).toBe('scanning 1783/1783 files (100%)')
    expect(formatScanProgress({ scanPhase: 'scanning', filesDone: 0, filesTotal: 0 })).toBe('scanning workspace files')
    expect(formatScanProgress({ scanPhase: 'resolving', filesDone: 1783, filesTotal: 1783 })).toBe(
      'resolving cross-file edges for 1783 files',
    )
    expect(formatScanProgress({ filesDone: 5, filesTotal: 10 })).toBe('walking workspace files')
    // clamp 越界计数，不输出 120% / 负数
    expect(formatScanProgress({ scanPhase: 'scanning', filesDone: 12, filesTotal: 10 })).toBe('scanning 10/10 files (100%)')
    expect(formatScanProgress({ scanPhase: 'scanning', filesDone: -1, filesTotal: 10 })).toBe('scanning 0/10 files (0%)')
  })

  it('indexBuildingNote includes root label, progress, zero-is-not-absence wording and retry hint', () => {
    const note = indexBuildingNote('fixture-project', { scanPhase: 'scanning', filesDone: 34, filesTotal: 100 })
    expect(note).toContain('⏳ index rebuilding in `fixture-project`')
    expect(note).toContain('workspace index still building')
    expect(note).toContain('scanning 34/100 files (34%)')
    expect(note).toContain('results may be partial')
    expect(note).toContain('zero rows now are NOT evidence of absence')
    expect(note).toContain(INDEX_REBUILD_RETRY_HINT)
    expect(note).not.toContain('no indexed declaration')
    expect(indexBuildingNote('', { scanPhase: 'resolving', filesDone: 10, filesTotal: 10 })).not.toContain(' in ``')
  })
})
