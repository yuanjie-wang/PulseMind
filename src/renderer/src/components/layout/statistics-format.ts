// ── Usage statistics formatting helpers (pure logic) ──
// Kept out of StatisticsPage so node-env vitest can import them without
// pulling in antd / echarts.

type TokenUnit = readonly [factor: number, suffix: string]

const ZH_TOKEN_UNITS: readonly TokenUnit[] = [
  [1e8, '亿'],
  [1e4, '万'],
  [1e3, '千'],
]

const EN_TOKEN_UNITS: readonly TokenUnit[] = [
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
]

function formatScaled(v: number, units: readonly TokenUnit[]): string {
  if (!Number.isFinite(v) || v <= 0) return '0'
  for (let i = 0; i < units.length; i++) {
    const [factor, suffix] = units[i]
    if (v < factor) continue
    const scaled = v / factor
    const rounded = Number(scaled.toFixed(1))
    const next = units[i - 1]
    // Rounded display must not spill into the next unit (9999 → 1.0万, not
    // 10.0千; 99,999,999 → 1.0亿, not 10000.0万).
    if (next && rounded >= next[0] / factor) {
      return `${(v / next[0]).toFixed(1)}${next[1]}`
    }
    return `${scaled.toFixed(1)}${suffix}`
  }
  return Math.round(v).toLocaleString()
}

/** Hover-total format: 亿/万/千 for zh, B/M/K for en, always one decimal on
 *  unit-scaled values (unlike headline formatCompact, which trims .0). */
export function formatTokenTotal(n: number, locale: string): string {
  return formatScaled(n, locale === 'zh' ? ZH_TOKEN_UNITS : EN_TOKEN_UNITS)
}

export interface VolumeTooltipItem {
  marker?: string
  seriesName?: string
  value?: number | string | null
  axisValue?: string | number
  axisValueLabel?: string
  name?: string
}

export interface VolumeTooltipOptions {
  totalLabel: string
  locale: string
  dividerColor: string
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

/** Custom ECharts axis-tooltip body for the stacked token-volume charts:
 *  same per-series detail rows as the default, plus the hovered slot's total
 *  token consumption appended at the bottom with compact unit formatting. */
export function buildVolumeTooltipHtml(params: unknown, options: VolumeTooltipOptions): string {
  const raw = Array.isArray(params) ? params : [params]
  const items = raw.filter((p): p is VolumeTooltipItem => !!p && typeof p === 'object')
  if (items.length === 0) return ''

  const first = items[0]
  const header = String(first.axisValueLabel ?? first.axisValue ?? first.name ?? '')
  const rows = items
    .map((item) => {
      const value = Number(item.value)
      const exact = Number.isFinite(value) ? value.toLocaleString() : '0'
      const marker = typeof item.marker === 'string' ? item.marker : ''
      return (
        `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;line-height:1.7">` +
        `<span>${marker}${escapeHtml(String(item.seriesName ?? ''))}</span>` +
        `<span style="font-variant-numeric:tabular-nums">${exact}</span>` +
        `</div>`
      )
    })
    .join('')
  const total = items.reduce((sum, item) => {
    const value = Number(item.value)
    return sum + (Number.isFinite(value) ? value : 0)
  }, 0)

  return (
    `<div style="min-width:180px">` +
    (header ? `<div style="font-weight:600;margin-bottom:4px">${escapeHtml(header)}</div>` : '') +
    rows +
    `<div style="margin-top:6px;padding-top:6px;border-top:1px solid ${options.dividerColor};display:flex;justify-content:space-between;gap:16px;font-weight:600">` +
    `<span>${escapeHtml(options.totalLabel)}</span>` +
    `<span style="font-variant-numeric:tabular-nums">${escapeHtml(formatTokenTotal(total, options.locale))}</span>` +
    `</div></div>`
  )
}
