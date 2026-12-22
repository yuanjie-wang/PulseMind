// ── URL trigger vocabulary (shared by the store normalizer, the editor form
// and the form assistant's sanitizer) ──
// One definition of "a watchable page" and "a sane interval", so the three
// sides cannot drift: the store clamps what it persists, the form validates
// what the user types, and the assistant patch is sanitized with the same
// two functions.

export const URL_INTERVAL_MIN = 15
export const URL_INTERVAL_MAX = 1440
export const URL_INTERVAL_DEFAULT = 60
/** The interval choices the editor offers. */
export const URL_INTERVAL_OPTIONS = [15, 30, 60, 180, 360, 720, 1440] as const

/** An http(s) URL without embedded credentials; loopback names are refused
 *  here (the poller also refuses private ADDRESSES at fetch time — this is
 *  the cheap pre-filter that keeps an obviously unusable trigger out of the
 *  store). Undefined = not a watchable page. */
export function normalizeUrlTriggerUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const text = raw.trim()
  if (!text) return undefined
  let parsed: URL
  try {
    parsed = new URL(text)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  if (parsed.username || parsed.password) return undefined
  const host = parsed.hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost')) return undefined
  return parsed.href
}

/** Whole minutes, clamped to [URL_INTERVAL_MIN, URL_INTERVAL_MAX]; an absent,
 *  non-numeric or non-positive value lands on the default. */
export function clampUrlIntervalMinutes(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(n) || n <= 0) return URL_INTERVAL_DEFAULT
  return Math.min(URL_INTERVAL_MAX, Math.max(URL_INTERVAL_MIN, Math.round(n)))
}
