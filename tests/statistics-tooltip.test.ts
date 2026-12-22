import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildVolumeTooltipHtml,
  formatTokenTotal,
} from '../src/renderer/src/components/layout/statistics-format'
import zhDict from '../src/renderer/src/i18n/locales/zh'
import enDict from '../src/renderer/src/i18n/locales/en'

const ROOT = join(__dirname, '..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')

describe('formatTokenTotal', () => {
  it('formats zh token totals with 亿/万/千 units and one decimal', () => {
    expect(formatTokenTotal(0, 'zh')).toBe('0')
    expect(formatTokenTotal(999, 'zh')).toBe('999')
    expect(formatTokenTotal(1000, 'zh')).toBe('1.0千')
    expect(formatTokenTotal(1234, 'zh')).toBe('1.2千')
    expect(formatTokenTotal(10000, 'zh')).toBe('1.0万')
    expect(formatTokenTotal(123456, 'zh')).toBe('12.3万')
    expect(formatTokenTotal(100_000_000, 'zh')).toBe('1.0亿')
    expect(formatTokenTotal(123_456_789, 'zh')).toBe('1.2亿')
  })

  it('promotes rounded edge values so a unit never spills into the next one', () => {
    expect(formatTokenTotal(9999, 'zh')).toBe('1.0万')
    expect(formatTokenTotal(99_999_999, 'zh')).toBe('1.0亿')
  })

  it('uses B/M/K for en with the same one-decimal rule and guards bad input', () => {
    expect(formatTokenTotal(999, 'en')).toBe('999')
    expect(formatTokenTotal(1000, 'en')).toBe('1.0K')
    expect(formatTokenTotal(1_234_567, 'en')).toBe('1.2M')
    expect(formatTokenTotal(999_999, 'en')).toBe('1.0M')
    expect(formatTokenTotal(1_234_567_890, 'en')).toBe('1.2B')
    expect(formatTokenTotal(Number.NaN, 'zh')).toBe('0')
  })
})

describe('buildVolumeTooltipHtml', () => {
  const params = [
    { axisValueLabel: '12-22', marker: '<span class="dot"></span>', seriesName: '输出 Token', value: 1234 },
    { axisValueLabel: '12-22', marker: '<span class="dot"></span>', seriesName: '缓存命中输入', value: 20000 },
    { axisValueLabel: '12-22', marker: '<span class="dot"></span>', seriesName: '未命中输入', value: 30000 },
  ]

  it('keeps the per-series detail rows and appends the slot total', () => {
    const html = buildVolumeTooltipHtml(params, {
      totalLabel: '总消耗 Token',
      locale: 'zh',
      dividerColor: '#333333',
    })
    expect(html).toContain('12-22')
    expect(html).toContain('输出 Token')
    expect(html).toContain('缓存命中输入')
    expect(html).toContain('未命中输入')
    expect(html).toContain('1,234')
    expect(html).toContain('20,000')
    expect(html).toContain('30,000')
    expect(html).toContain('总消耗 Token')
    // 1234 + 20000 + 30000 = 51234 → 5.1万
    expect(html).toContain('5.1万')
    expect(html).toContain('border-top:1px solid #333333')
  })

  it('escapes labels and tolerates a single object or empty params', () => {
    const html = buildVolumeTooltipHtml(
      [{ axisValueLabel: '<b>day</b>', seriesName: '<img src=x>', value: 1500 }],
      { totalLabel: 'A&B', locale: 'zh', dividerColor: '#000' },
    )
    expect(html).toContain('&lt;b&gt;day&lt;/b&gt;')
    expect(html).toContain('&lt;img src=x&gt;')
    expect(html).toContain('A&amp;B')
    expect(html).not.toContain('<img src=x>')
    expect(html).toContain('1.5千')

    const single = buildVolumeTooltipHtml(
      { axisValue: '12-22', seriesName: '输出 Token', value: 1000 },
      { totalLabel: '总消耗 Token', locale: 'zh', dividerColor: '#000' },
    )
    expect(single).toContain('12-22')
    expect(single).toContain('1.0千')
    expect(buildVolumeTooltipHtml(null, { totalLabel: '总消耗 Token', locale: 'zh', dividerColor: '#000' })).toBe('')
  })
})

describe('statistics page wiring and i18n', () => {
  it('wires the custom tooltip formatter and total label into all three volume charts', () => {
    const src = read('src/renderer/src/components/layout/StatisticsPage.tsx')
    expect(src).toContain("import { buildVolumeTooltipHtml } from './statistics-format'")
    expect(src).toContain('buildVolumeTooltipHtml(params,')
    expect(src).not.toContain('valueFormatter: (v: number) => v.toLocaleString()')
    expect(src.match(/totalLabel=\{t\('statisticsDrawer\.tooltipTotalLabel'\)\}/g)?.length).toBe(3)
    expect(src).toContain('[data, outputLabel, cachedLabel, uncachedLabel, totalLabel, locale, isDark]')
  })

  it('provides the tooltip total label in both locales', () => {
    for (const dict of [zhDict, enDict]) {
      const value = (dict.statisticsDrawer as Record<string, unknown>).tooltipTotalLabel
      expect(typeof value).toBe('string')
      expect(value).toBeTruthy()
    }
    expect(zhDict.statisticsDrawer.tooltipTotalLabel).toContain('Token')
    expect(enDict.statisticsDrawer.tooltipTotalLabel).toContain('Token')
  })
})
