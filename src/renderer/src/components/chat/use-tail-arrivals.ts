// ── Tail arrivals ──
// How many transcript rows landed BELOW the viewport while the user was
// reading above the tail. Both transcript hosts show it on the 「回到底部」
// button (2026-12-22): a bare arrow does not say whether one tool card or a
// whole answer is waiting, so the reader could not judge whether it was worth
// going down yet.
//
// The count only grows on a GROWTH of `count` while `away` is true. A row
// that grows in place (streaming text inside its own live segment) is not an
// arrival. A change of `resetKey` (the conversation swapped under a still-
// mounted view) re-baselines without counting — that is a whole other thread
// arriving, not new messages in the one being read — and arriving back at the
// bottom clears it.

import { useEffect, useRef, useState } from 'react'

export function useTailArrivals(count: number, away: boolean, resetKey: unknown): number {
  const [arrivals, setArrivals] = useState(0)
  const awayRef = useRef(false)
  useEffect(() => {
    awayRef.current = away
  }, [away])
  const prevCountRef = useRef(count)
  const prevKeyRef = useRef(resetKey)
  useEffect(() => {
    const switched = prevKeyRef.current !== resetKey
    prevKeyRef.current = resetKey
    const prev = prevCountRef.current
    prevCountRef.current = count
    if (switched) {
      setArrivals(0)
      return
    }
    if (count > prev && awayRef.current) setArrivals((n) => n + (count - prev))
  }, [count, resetKey])
  useEffect(() => {
    if (!away) setArrivals(0)
  }, [away])
  return arrivals
}
