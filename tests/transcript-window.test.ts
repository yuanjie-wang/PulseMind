import { describe, expect, it } from 'vitest'
import {
  computeTranscriptWindow,
  initialTranscriptWindow,
  EST_SEGMENT_HEIGHT,
  INITIAL_TAIL_SEGMENTS,
  OVERSCAN_PX,
} from '../src/renderer/src/utils/transcript-window'

const keys = (n: number): string[] => Array.from({ length: n }, (_, i) => `s${i}`)

describe('transcript windowing math', () => {
  it('initialTranscriptWindow mounts the tail chunk and estimates the hidden prefix', () => {
    expect(initialTranscriptWindow(0)).toEqual({ start: 0, end: 0, topSpacer: 0, middleSpacer: 0 })
    expect(initialTranscriptWindow(10)).toEqual({ start: 0, end: 10, topSpacer: 0, middleSpacer: 0 })
    const w = initialTranscriptWindow(100)
    expect(w.start).toBe(100 - INITIAL_TAIL_SEGMENTS)
    expect(w.end).toBe(100)
    expect(w.topSpacer).toBe(w.start * EST_SEGMENT_HEIGHT)
    expect(w.middleSpacer).toBe(0)
  })

  it('empty transcript and zero-height viewport (jsdom/hidden) render everything', () => {
    expect(computeTranscriptWindow({
      keys: [], heights: new Map(), viewportHeight: 600, scrollTop: 0, following: true, estimate: 100,
    })).toEqual({ start: 0, end: 0, topSpacer: 0, middleSpacer: 0 })
    expect(computeTranscriptWindow({
      keys: keys(30), heights: new Map(), viewportHeight: 0, scrollTop: 9999, following: false, estimate: 100,
    })).toEqual({ start: 0, end: 30, topSpacer: 0, middleSpacer: 0 })
  })

  it('following anchors the window to the tail by measured/unmeasured heights', () => {
    const n = 200
    const heights = new Map<string, number>()
    for (let i = 0; i < n; i += 1) heights.set(`s${i}`, 100)
    const w = computeTranscriptWindow({
      keys: keys(n), heights, viewportHeight: 500, scrollTop: 0, following: true, estimate: 100,
    })
    // budget = 500 + 800 = 13 segments of 100px
    expect(w.end).toBe(n)
    expect(w.start).toBe(n - 13)
    expect(w.topSpacer).toBe((n - 13) * 100)
    expect(w.middleSpacer).toBe(0)
  })

  it('following uses the estimate for unmeasured segments', () => {
    const w = computeTranscriptWindow({
      keys: keys(50), heights: new Map(), viewportHeight: 400, scrollTop: 0, following: true, estimate: 200,
    })
    // budget = 1200 => 6 segments
    expect(w.start).toBe(44)
    expect(w.end).toBe(50)
    expect(w.topSpacer).toBe(44 * 200)
  })

  it('scrolled away windows around scrollTop with overscan and both spacers', () => {
    const n = 100
    const heights = new Map<string, number>(keys(n).map((k) => [k, 100]))
    const w = computeTranscriptWindow({
      keys: keys(n), heights, viewportHeight: 400, scrollTop: 2000, following: false, estimate: 100,
    })
    // viewport region 2000..2400; overscan 800 each side => segments ~12..31
    expect(w.start).toBeLessThanOrEqual(20)
    expect(w.start).toBeGreaterThan(0)
    expect(w.end).toBeGreaterThanOrEqual(24)
    expect(w.end).toBeLessThan(n)
    expect(w.topSpacer).toBe(w.start * 100)
    // hidden between window end and the separately rendered last segment
    expect(w.middleSpacer).toBe((n - 1 - w.end) * 100)
  })

  it('always leaves the last segment outside the spacers so tail stays mounted', () => {
    const n = 60
    const heights = new Map<string, number>(keys(n).map((k) => [k, 100]))
    const w = computeTranscriptWindow({
      keys: keys(n), heights, viewportHeight: 300, scrollTop: 0, following: false, estimate: 100,
    })
    expect(w.start).toBe(0)
    expect(w.end).toBeLessThan(n)
    expect(w.middleSpacer).toBe((n - 1 - w.end) * 100)
  })

  it('scrollTop below zero clamps and a viewport past the end still yields one segment', () => {
    const heights = new Map<string, number>([['s0', 100], ['s1', 100]])
    const w = computeTranscriptWindow({
      keys: keys(2), heights, viewportHeight: 500, scrollTop: -50, following: false, estimate: 100,
    })
    expect(w.start).toBe(0)
    expect(w.end).toBe(2)
    expect(w.topSpacer).toBe(0)
    expect(w.middleSpacer).toBe(0)

    const past = computeTranscriptWindow({
      keys: keys(3), heights, viewportHeight: 500, scrollTop: 99999, following: false, estimate: 100,
    })
    expect(past.end).toBeGreaterThan(past.start)
    expect(past.end).toBeLessThanOrEqual(3)
    expect(past.middleSpacer).toBeGreaterThanOrEqual(0)
  })

  it('overscan accounts for exact boundary contact', () => {
    const n = 20
    const heights = new Map<string, number>(keys(n).map((k) => [k, 100]))
    const w = computeTranscriptWindow({
      keys: keys(n), heights, viewportHeight: 100, scrollTop: 1000, following: false, estimate: 100,
    })
    // inclusive edges: top boundary 200 includes index 1; bottom 1900 includes index 19
    expect(w.start).toBe(1)
    expect(w.end).toBe(20)
    expect(OVERSCAN_PX).toBe(800)
  })
})
