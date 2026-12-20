/**
 * Pure windowing math for TranscriptView's virtualized segment list.
 *
 * Segments are rendered in normal flow between two spacer divs, so its height
 * is always `topSpacer + rendered + middleSpacer + lastSegment` (the last
 * segment — usually the live tail — is always mounted so tail-follow can see
 * growth immediately). Heights come from the measured-height cache; anything
 * not measured yet falls back to the running average (or the initial estimate).
 *
 * When the view is following the tail the window is anchored to the end rather
 * than to scrollTop: a streaming append must land inside the rendered window
 * even before the follower's next scroll update. When the user has scrolled
 * away, the window follows the viewport.
 */
export const EST_SEGMENT_HEIGHT = 120
export const OVERSCAN_PX = 800
export const INITIAL_TAIL_SEGMENTS = 48

export interface TranscriptSegmentWindow {
  /** First rendered index (inclusive) in the main window. */
  start: number
  /** Last rendered index (exclusive) in the main window. */
  end: number
  /** Estimated/measured height of hidden segments before `start`. */
  topSpacer: number
  /** Estimated/measured height of hidden segments between `end` and the
   *  separately-rendered last segment (0 when the window reaches the tail). */
  middleSpacer: number
}

export interface TranscriptWindowInput {
  keys: readonly string[]
  heights: ReadonlyMap<string, number>
  viewportHeight: number
  scrollTop: number
  following: boolean
  estimate: number
}

/** Initial render before any DOM measurement: only the tail chunk is mounted
 *  for a long transcript (short/settled ones still render whole). */
export function initialTranscriptWindow(total: number): TranscriptSegmentWindow {
  const start = Math.max(0, total - INITIAL_TAIL_SEGMENTS)
  return {
    start,
    end: total,
    topSpacer: start * EST_SEGMENT_HEIGHT,
    middleSpacer: 0,
  }
}

export function computeTranscriptWindow({
  keys,
  heights,
  viewportHeight,
  scrollTop,
  following,
  estimate,
}: TranscriptWindowInput): TranscriptSegmentWindow {
  const n = keys.length
  if (n === 0) return { start: 0, end: 0, topSpacer: 0, middleSpacer: 0 }
  // No layout engine (jsdom / hidden container): render everything rather than
  // culling against a 0px viewport.
  if (viewportHeight <= 0) return { start: 0, end: n, topSpacer: 0, middleSpacer: 0 }

  const heightAt = (i: number): number => heights.get(keys[i]) ?? estimate
  const sumRange = (from: number, to: number): number => {
    let sum = 0
    for (let i = from; i < to; i += 1) sum += heightAt(i)
    return sum
  }

  let start = 0
  let end = n

  if (following) {
    const budget = viewportHeight + OVERSCAN_PX
    let acc = 0
    start = n
    while (start > 0 && acc < budget) {
      start -= 1
      acc += heightAt(start)
    }
  } else {
    const top = Math.max(0, scrollTop)
    const minTop = top - OVERSCAN_PX
    const maxBottom = top + viewportHeight + OVERSCAN_PX
    let acc = 0
    start = n
    end = 0
    for (let i = 0; i < n; i += 1) {
      const h = heightAt(i)
      if (acc + h >= minTop && acc <= maxBottom) {
        if (start === n) start = i
        end = i + 1
      }
      acc += h
      if (acc > maxBottom && end > 0) break
    }
    if (end <= start) {
      start = Math.min(n - 1, start === n ? n - 1 : start)
      end = Math.min(n, start + 1)
    }
  }

  // The last segment is always rendered (tail-follow + live tail), so anything
  // between the window and the last one is a middle spacer instead of a tail
  // spacer that would hide it.
  const hiddenEnd = end < n ? n - 1 : n
  return {
    start,
    end,
    topSpacer: sumRange(0, start),
    middleSpacer: end < n ? sumRange(end, hiddenEnd) : 0,
  }
}
