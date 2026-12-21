import { describe, expect, it } from 'vitest'
import {
  adjustRangesAfterEdit,
  buildReadLedgerEntry,
  formatReadCoverage,
  mergeReadRanges,
  rangeContainsSpan,
  rangesCoverAll,
} from '../src/shared/diff/read-coverage'
import { findOccurrenceSpans } from '../src/shared/diff/edit-similarity'

describe('read-coverage: mergeReadRanges', () => {
  it('sorts, merges overlapping and adjacent ranges, drops invalid ones', () => {
    expect(mergeReadRanges([{ start: 5, end: 8 }, { start: 1, end: 3 }, { start: 4, end: 5 }])).toEqual([
      { start: 1, end: 8 },
    ])
    expect(mergeReadRanges([{ start: 3, end: 2 }, { start: 0, end: 0 }, { start: 2, end: 2 }])).toEqual([{ start: 2, end: 2 }])
    expect(mergeReadRanges([{ start: 1.9, end: 2.9 }])).toEqual([{ start: 1, end: 2 }])
    expect(mergeReadRanges([{ start: 10, end: 12 }, { start: 1, end: 1 }])).toEqual([
      { start: 1, end: 1 },
      { start: 10, end: 12 },
    ])
  })
})

describe('read-coverage: rangesCoverAll', () => {
  it('requires one continuous 1..total span', () => {
    expect(rangesCoverAll([{ start: 1, end: 500 }, { start: 501, end: 1200 }], 1200)).toBe(true)
    expect(rangesCoverAll([{ start: 1, end: 1199 }], 1200)).toBe(false)
    expect(rangesCoverAll([{ start: 2, end: 1200 }], 1200)).toBe(false)
    expect(rangesCoverAll([{ start: 1, end: 100 }, { start: 200, end: 1200 }], 1200)).toBe(false)
    expect(rangesCoverAll([], 10)).toBe(false)
    expect(rangesCoverAll([{ start: 1, end: 10 }], 0)).toBe(false)
  })
})

describe('read-coverage: rangeContainsSpan', () => {
  it('requires the whole span inside ONE observed range (not across a gap)', () => {
    const ranges = [{ start: 10, end: 20 }, { start: 40, end: 50 }]
    expect(rangeContainsSpan(ranges, 10, 20)).toBe(true)
    expect(rangeContainsSpan(ranges, 15, 15)).toBe(true)
    expect(rangeContainsSpan(ranges, 20, 21)).toBe(false)
    expect(rangeContainsSpan(ranges, 25, 45)).toBe(false)
    expect(rangeContainsSpan([{ start: 1, end: 10 }, { start: 11, end: 20 }], 5, 15)).toBe(true)
    expect(rangeContainsSpan(undefined, 1, 1)).toBe(false)
    expect(rangeContainsSpan([], 1, 1)).toBe(false)
  })
})

describe('read-coverage: formatReadCoverage', () => {
  it('renders merged ranges and optional total line count', () => {
    expect(formatReadCoverage({ ranges: [{ start: 1, end: 500 }, { start: 800, end: 1200 }], totalLines: 1500 })).toBe(
      ' Read so far: lines 1-500, lines 800-1200 of 1500.',
    )
    expect(formatReadCoverage({ ranges: [{ start: 3, end: 3 }] })).toBe(' Read so far: line 3.')
    expect(formatReadCoverage({})).toBe('')
    expect(formatReadCoverage({ ranges: [] })).toBe('')
  })
})

describe('read-coverage: buildReadLedgerEntry', () => {
  it('accumulates consecutive pages and clears partial once the file is fully covered', () => {
    const first = buildReadLedgerEntry({
      mtime: 'm1', size: 100, totalLines: 1500, offset: 1, ranges: [{ start: 1, end: 1000 }],
    })
    expect(first).toEqual({
      mtime: 'm1', size: 100, partial: true, totalLines: 1500, ranges: [{ start: 1, end: 1000 }],
    })
    const second = buildReadLedgerEntry({
      previous: first, mtime: 'm1', size: 100, totalLines: 1500, offset: 1001, ranges: [{ start: 1001, end: 1500 }],
    })
    expect(second).toEqual({ mtime: 'm1', size: 100 })
  })

  it('drops prior ranges when mtime or size changed, and keeps a pattern read partial even if it covers all lines', () => {
    const prev = buildReadLedgerEntry({
      mtime: 'm1', size: 100, totalLines: 10, offset: 1, ranges: [{ start: 1, end: 5 }],
    })
    const changed = buildReadLedgerEntry({
      previous: prev, mtime: 'm2', size: 100, totalLines: 10, offset: 6, ranges: [{ start: 6, end: 10 }],
    })
    expect(changed.ranges).toEqual([{ start: 6, end: 10 }])
    expect(changed.partial).toBe(true)

    const pattern = buildReadLedgerEntry({
      mtime: 'm1', size: 100, totalLines: 3, offset: 1, ranges: [{ start: 1, end: 3 }], forcePartial: true,
    })
    expect(pattern.partial).toBe(true)
    expect(pattern.ranges).toEqual([{ start: 1, end: 3 }])
  })

  it('offset=1 read of an empty-total response is treated as full', () => {
    expect(buildReadLedgerEntry({ mtime: 'm', size: 0, totalLines: 0, offset: 1, ranges: [] })).toEqual({ mtime: 'm', size: 0 })
    expect(buildReadLedgerEntry({ mtime: 'm', size: 0, totalLines: 0, offset: 2, ranges: [] }).partial).toBe(true)
  })
})

describe('read-coverage: adjustRangesAfterEdit', () => {
  it('shifts later ranges and grows the edited range by the line delta', () => {
    const out = adjustRangesAfterEdit(
      [{ start: 1, end: 2 }, { start: 5, end: 6 }],
      10,
      { startLine: 2, endLine: 2 },
      'a',
      'a\nb\nc',
    )
    expect(out).toEqual({ ranges: [{ start: 1, end: 4 }, { start: 7, end: 8 }], totalLines: 12 })
  })

  it('handles deletions and leaves untouched ranges alone', () => {
    const out = adjustRangesAfterEdit(
      [{ start: 1, end: 2 }, { start: 5, end: 8 }],
      10,
      { startLine: 6, endLine: 7 },
      'x\ny',
      'z',
    )
    expect(out).toEqual({ ranges: [{ start: 1, end: 2 }, { start: 5, end: 7 }], totalLines: 9 })
    const before = adjustRangesAfterEdit([{ start: 5, end: 6 }], undefined, { startLine: 1, endLine: 1 }, 'a\nb', 'a')
    expect(before).toEqual({ ranges: [{ start: 4, end: 5 }], totalLines: undefined })
  })
})

describe('findOccurrenceSpans', () => {
  it('reports 1-based inclusive line spans for single-line and multi-line occurrences', () => {
    const content = 'a\nfoo\nb\nfoo\nfoo\nbar\n'
    const { total, spans } = findOccurrenceSpans(content, 'foo')
    expect(total).toBe(3)
    expect(spans.map((s) => [s.startLine, s.endLine])).toEqual([[2, 2], [4, 4], [5, 5]])

    const multi = findOccurrenceSpans('one\ntwo\nthree\nfour\n', 'two\nthree')
    expect(multi.total).toBe(1)
    expect(multi.spans[0]).toMatchObject({ startLine: 2, endLine: 3, offset: 4 })

    const trailing = findOccurrenceSpans('a\nx\nb\n', 'x\n')
    expect(trailing.spans[0]).toMatchObject({ startLine: 2, endLine: 2 })
  })

  it('caps the span list while keeping the true total count', () => {
    const content = Array.from({ length: 15 }, () => 'hit').join('\n')
    const { total, spans } = findOccurrenceSpans(content, 'hit', 4)
    expect(total).toBe(15)
    expect(spans).toHaveLength(4)
  })
})
