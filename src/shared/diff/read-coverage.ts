/**
 * Line-interval bookkeeping for the read-before-write ledger (2026-12-21).
 *
 * A partial read used to be a single boolean: any offset > 1 or pattern read
 * marked the path `partial: true` forever, so a file over the 1000-line read
 * cap could NEVER become fully read (offset 1 + page 2 still had offset > 1)
 * and every edit/write was blocked until the model escaped through `script`.
 * These pure helpers turn the boolean into merged, 1-based inclusive line
 * ranges: consecutive paged reads accumulate coverage, full coverage clears
 * the partial flag, and an edit whose unique old_str lies inside a range the
 * model has actually seen is allowed without demanding a full read.
 */

export interface ReadRange {
  /** 1-based, inclusive */
  start: number
  /** 1-based, inclusive */
  end: number
}

export interface ReadLedgerEntry {
  mtime: string
  size: number
  /** true = the model has only seen part of the file; overwrite stays gated. */
  partial?: boolean
  /** merged observed line ranges (1-based inclusive); absent for legacy/office partial paths */
  ranges?: ReadRange[]
  totalLines?: number
}

export function mergeReadRanges(ranges: ReadRange[]): ReadRange[] {
  const cleaned = ranges
    .filter((r) => Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= 1 && r.start <= r.end)
    .map((r) => ({ start: Math.max(1, Math.floor(r.start)), end: Math.floor(r.end) }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const out: ReadRange[] = []
  for (const r of cleaned) {
    const last = out[out.length - 1]
    if (last && r.start <= last.end + 1) {
      last.end = Math.max(last.end, r.end)
    } else {
      out.push({ ...r })
    }
  }
  return out
}

export function rangesCoverAll(ranges: ReadRange[], totalLines: number): boolean {
  if (totalLines <= 0) return false
  const merged = mergeReadRanges(ranges)
  if (merged.length === 0) return false
  return merged[0].start <= 1 && merged[0].end >= totalLines
}

/** Whole-line containment: the old_str span must sit inside ONE observed
 *  range — spanning a gap between two paged reads is not a continuous read. */
export function rangeContainsSpan(ranges: ReadRange[] | undefined, startLine: number, endLine: number): boolean {
  if (!ranges || ranges.length === 0) return false
  return mergeReadRanges(ranges).some((r) => r.start <= startLine && r.end >= endLine)
}

/** Human-readable range list for error messages: "1-500, 800-1200 of 1500". */
export function formatReadCoverage(entry: Pick<ReadLedgerEntry, 'ranges' | 'totalLines'>): string {
  if (!entry.ranges || entry.ranges.length === 0) return ''
  const merged = mergeReadRanges(entry.ranges)
  const text = merged
    .map((r) => (r.start === r.end ? `line ${r.start}` : `lines ${r.start}-${r.end}`))
    .join(', ')
  return ` Read so far: ${text}${entry.totalLines && entry.totalLines > 0 ? ` of ${entry.totalLines}` : ''}.`
}

export interface ReadLedgerBuildOptions {
  previous?: ReadLedgerEntry
  mtime: string
  size: number
  totalLines: number
  ranges: ReadRange[]
  /** pattern reads stay partial even if the matched segments happen to cover the file */
  forcePartial?: boolean
  offset: number
}

export function buildReadLedgerEntry(opts: ReadLedgerBuildOptions): ReadLedgerEntry {
  const { previous, mtime, size, totalLines, ranges, forcePartial, offset } = opts
  const compatible = previous && previous.ranges && previous.mtime === mtime && previous.size === size
    ? previous.ranges
    : []
  const merged = mergeReadRanges([...compatible, ...ranges])
  const full = !forcePartial && (totalLines > 0 ? rangesCoverAll(merged, totalLines) : offset <= 1)
  if (full) return { mtime, size }
  return {
    mtime,
    size,
    partial: true,
    ...(totalLines > 0 ? { totalLines } : {}),
    ...(merged.length > 0 ? { ranges: merged } : {}),
  }
}

/** Post-edit range drift: inserting/removing lines inside a read range moves
 *  every later range. Keeps a partial entry partial (an edit is not a full
 *  read) while preserving the ranges the model has already inspected. */
export function adjustRangesAfterEdit(
  ranges: ReadRange[],
  totalLines: number | undefined,
  span: { startLine: number; endLine: number },
  oldText: string,
  newText: string,
): { ranges: ReadRange[]; totalLines: number | undefined } {
  const delta = (newText.match(/\n/g)?.length ?? 0) - (oldText.match(/\n/g)?.length ?? 0)
  const adjusted = ranges.map((r) => {
    if (r.end < span.startLine) return { ...r }
    if (r.start > span.endLine) return { start: r.start + delta, end: r.end + delta }
    return { start: r.start, end: Math.max(r.start, r.end + delta) }
  })
  return {
    ranges: mergeReadRanges(adjusted),
    totalLines: totalLines != null ? Math.max(1, totalLines + delta) : undefined,
  }
}
