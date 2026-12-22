// ── Date & time formatting (2026-12-22) ──
// One formatter for every "absolute moment" the UI prints (file mtimes, run
// start times, next-fire times). These used to call `toLocaleString()` with
// no locale: the result followed the OS locale and always carried seconds —
// `12/22/2026, 9:41:07 AM` beside the app's own 「11月6日 18:02」, two
// conventions on one screen. This helper follows the APP's language, drops
// the seconds (nothing in the UI needs them), and is testable with an
// explicit locale and clock.

import { getI18nLocale, type Locale } from '../i18n'

const NUMERIC: Record<Locale, Intl.DateTimeFormatOptions> = {
  zh: { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false },
  en: { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' },
}

const cache = new Map<Locale, Intl.DateTimeFormat>()

function formatter(locale: Locale): Intl.DateTimeFormat {
  let f = cache.get(locale)
  if (!f) {
    f = new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'zh-CN', { ...NUMERIC[locale], hourCycle: locale === 'zh' ? 'h23' : undefined })
    cache.set(locale, f)
  }
  return f
}

/** `2026/12/22 09:41` (zh) or `12/22/2026, 9:41 AM` (en). An unparseable input
 *  returns an empty string — a caller printing `· ${date}` then prints
 *  nothing rather than "Invalid Date". */
export function formatDateTime(value: string | number | Date | null | undefined, locale: Locale = getI18nLocale()): string {
  if (value === null || value === undefined || value === '') return ''
  const d = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(d.getTime())) return ''
  return formatter(locale).format(d)
}
