/**
 * Background wall-clock timeout helpers (2026-12-21).
 *
 * Background processes are deliberately timer-free by default (their whole
 * point is to outlive a turn), but a forgotten test run must not live forever
 * with no upper bound. Callers can pass an optional wall-clock timeout — from
 * `exec { timeout: seconds }` (foreground: idle timeout, background: wall
 * clock) or `agent.shell.background(..., { timeoutMs })` — and the main-side
 * terminal arms one kill timer for it. Absent/invalid means unlimited, the
 * historical behaviour.
 */

/** setTimeout's ceiling (~24.85 days) — larger values overflow to 1ms. */
export const MAX_BACKGROUND_TIMER_MS = 2_147_483_647

export function normalizeBackgroundTimeoutMs(value: unknown): number | undefined {
  const ms = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(ms) || ms <= 0) return undefined
  return Math.min(Math.floor(ms), MAX_BACKGROUND_TIMER_MS)
}

/** `exec`'s `timeout` input is expressed in seconds. */
export function backgroundTimeoutMsFromSeconds(value: unknown): number | undefined {
  const sec = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN
  if (!Number.isFinite(sec) || sec <= 0) return undefined
  return normalizeBackgroundTimeoutMs(Math.round(sec * 1000))
}

/** Compact human duration for prompts/logs: `45s`, `5m`, `5m 10s`, `1h 5m`. */
export function formatBackgroundDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  if (totalSec < 60) return `${totalSec}s`
  const min = Math.floor(totalSec / 60)
  if (min < 60) {
    const sec = totalSec % 60
    return sec ? `${min}m ${sec}s` : `${min}m`
  }
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`
}
