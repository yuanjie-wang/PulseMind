/**
 * Day dividers in the transcript (2026-12-22).
 *
 * A conversation that spans several days used to read as one unbroken stream:
 * the only timestamps sit in hover-revealed action rows, so there was nothing
 * on screen to say that this answer was written yesterday. When the calendar
 * day changes between two neighbouring segments, a thin centred label marks
 * the boundary — 「今天」/「昨天」 for the two nearest days, a plain date after
 * that. Nothing is drawn before the first segment, and a segment with no
 * timestamp (the streaming tail carries an empty createdAt) never opens a new
 * day: an unknown time is not evidence of a boundary.
 *
 * Pure helpers live here next to the component so the day logic can be unit
 * tested without a DOM; both transcript hosts (ChatBody's windowed render and
 * TranscriptView) draw the same divider.
 */
import React from 'react'
import type { Segment } from './message-segments'
import { MESSAGE_COLUMN_MAX_WIDTH } from '../../../../shared/ui/layout-widths'
import { FONT_SIZE } from '../../theme/tokens'

/** Local calendar day of a timestamp as `YYYY-MM-DD`; null when the input is
 *  empty, missing or unparseable. Local, not UTC: the user reads "today" in
 *  their own timezone. */
export function localDayKey(ts: string | number | Date | null | undefined): string | null {
  if (ts === null || ts === undefined || ts === '') return null
  const d = ts instanceof Date ? ts : new Date(ts)
  const ms = typeof ts === 'number' ? ts : d.getTime()
  if (!Number.isFinite(ms)) return null
  const local = new Date(ms)
  const y = local.getFullYear()
  const m = String(local.getMonth() + 1).padStart(2, '0')
  const day = String(local.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** The day a segment belongs to: its first message's timestamp. */
export function segmentDayKey(seg: Segment): string | null {
  if (seg.type === 'single') return localDayKey(seg.msg.createdAt)
  for (const m of seg.msgs) {
    const key = localDayKey(m.createdAt)
    if (key) return key
  }
  return null
}

/** Whether a divider belongs between two neighbouring segments: both must
 *  carry a day and the days must differ. */
export function opensNewDay(prev: string | null, cur: string | null): boolean {
  return prev !== null && cur !== null && prev !== cur
}

export interface DayLabelOptions {
  /** Translator for the two relative labels. */
  t: (path: string, values?: Record<string, string | number>) => string
  /** Formats an absolute day for the non-relative case (locale-aware). */
  formatDate: (date: Date) => string
  now?: number
}

/** 「今天」/「昨天」, else the formatted date. */
export function dayDividerLabel(dayKey: string, opts: DayLabelOptions): string {
  const now = opts.now ?? Date.now()
  const today = localDayKey(now)
  const yesterday = localDayKey(now - 24 * 60 * 60 * 1000)
  if (dayKey === today) return opts.t('chatView.dayDivider.today')
  if (dayKey === yesterday) return opts.t('chatView.dayDivider.yesterday')
  const [y, m, d] = dayKey.split('-').map(Number)
  const date = new Date(y, (m ?? 1) - 1, d ?? 1)
  // Same year → month and day only; an older year spells the year out.
  if (y === new Date(now).getFullYear()) return opts.formatDate(date)
  return `${opts.formatDate(date)} ${y}`
}

/** Locale-aware formatter for the absolute label (shared by both hosts). */
export function dayDateFormatter(locale: string): (date: Date) => string {
  const localeTag = locale === 'en' ? 'en-US' : 'zh-CN'
  const sameYear = new Intl.DateTimeFormat(localeTag, { month: locale === 'en' ? 'short' : 'long', day: 'numeric' })
  return (date: Date): string => sameYear.format(date)
}

/** The centred label over a hairline. Inset so it lines up with the message
 *  column the host is drawing. */
export function DayDivider({ label, inset = 24 }: { label: string; inset?: number }): React.ReactElement {
  const rule: React.CSSProperties = { flex: 1, height: 1, background: 'var(--pm-border-hairline)' }
  return (
    <div
      data-day-divider=""
      aria-hidden="true"
      style={{ display: 'flex', alignItems: 'center', gap: 12, maxWidth: MESSAGE_COLUMN_MAX_WIDTH, margin: '16px auto 4px', padding: `0 ${inset}px`, boxSizing: 'border-box' }}
    >
      <span style={rule} />
      <span style={{ fontSize: FONT_SIZE.xs, color: 'var(--pm-text-muted)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>{label}</span>
      <span style={rule} />
    </div>
  )
}
