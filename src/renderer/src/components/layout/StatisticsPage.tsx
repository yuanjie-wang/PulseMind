// ── Usage statistics page ──
// Formerly StatisticsDrawer, a standard view since PLAN-0.4.0. Fetches on mount
// (the page unmounts when the user leaves the view, so every visit re-fetches).
//
// 2026-12-16 回检面板升级：单次拉 `getUsageAnalytics`（volume + 缓存效率 +
// script ROI + 工具榜四板块）。Range 切换器（近 7 天 / 30 天 / 全部）只作用于
// 后三个板块；token 趋势保持固定三窗口（12h/7d/6mo）。切换时不清数据——
// 旧板块留在屏上直到新数据落地（查询是一次性聚合，无中间 loading 态）。
// 2026-12-22：旧数据留屏期间面板调暗（refreshing），不再让旧数字冒充新范围；
// 加载失败有专门的失败态与重试（此前没有 catch，失败后页面按「暂无数据」渲染）。
//
// The charts no longer carry a private Tailwind palette: series colours come
// from the app's own semantic tokens (`--pm-warn` orange for output; cached and
// uncached input share the link-blue family in two shades: `--pm-link-soft` /
// `--pm-link`) and are read through PALETTE because echarts canvases cannot
// consume CSS vars. The built-in echarts 'dark' theme is
// deliberately NOT used: it paints its own #100c2a background, which showed as
// three navy blocks on the page's #141414 ground. Every colour is set
// explicitly per mode instead, and setOption runs with notMerge on each mode
// change, so a theme toggled with the page open just re-skins the same instance.

import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Segmented, Typography } from 'antd'
import * as echarts from 'echarts/core'
import { BarChart, LineChart } from 'echarts/charts'
import { GridComponent, LegendComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'
import { useTranslation } from '../../i18n/useTranslation'
import { useThemeMode } from '../../theme/mode'
import { PALETTE } from '../../theme/palette'
import { FONT_SIZE, TABULAR_NUMS } from '../../theme/tokens'
import CenteredPage from './CenteredPage'
import { buildVolumeTooltipHtml } from './statistics-format'
import { EmptyState } from '../common/EmptyState'
import { LoadErrorState } from '../common/LoadErrorState'
import { Skeleton, SkeletonBar } from '../common/Skeleton'
import type { UsageAnalytics } from '../../types/conversation'

const { Text, Title } = Typography

// 该页只画堆叠柱图 + 命中率折线（bar/line + grid/tooltip/legend + canvas）——
// echarts/core 按需注册把 chunk 从全量 echarts 的 ~1.13MB 砍到实际用到的内核。
// 页面路由本就懒加载，这砍的是「打开统计页」的首开，不是应用启动。
echarts.use([BarChart, LineChart, GridComponent, LegendComponent, TooltipComponent, CanvasRenderer])

/** Three chart series borrow the app's semantic tokens (2026-12-19 audit #5):
 *  output = warn orange; cached and uncached input are the same link-blue family
 *  in two shades (cached = link-soft light rung, uncached = link base) so the
 *  stacked input reads as one quantity split by cache hit. Output is the page's
 *  lead series; cached sits between output and uncached input. */
const OUTPUT_COLOR = { light: PALETTE.light['--pm-warn'], dark: PALETTE.dark['--pm-warn'] }
const INPUT_COLOR = { light: PALETTE.light['--pm-link'], dark: PALETTE.dark['--pm-link'] }
const CACHED_COLOR = { light: PALETTE.light['--pm-link-soft'], dark: PALETTE.dark['--pm-link-soft'] }

/** Segmented 的「全部」用 0 表示（Segmented 值要可比较），映射回 null。 */
type RangeValue = 7 | 30 | 0
const ALL_RANGE: RangeValue = 0
const DEFAULT_RANGE: RangeValue = 30

/** 每次省下的独立工具往返按 ~850 输出 token 粗估（2026-12-13 手工回检：
 *  1266 次往返 ≈ 1.08M output token，~853/往返）。只是量级参考，板面带口径注。 */
const EST_OUTPUT_TOKENS_PER_ROUND_TRIP = 850

const TOOLS_MAX_ROWS = 20

/** Chart chrome per mode, resolved from the palette — echarts cannot read CSS vars.
 *  Each side maps the role it used to hardcode onto the nearest system token. */
function chartChrome(isDark: boolean) {
  const p = isDark ? PALETTE.dark : PALETTE.light
  return isDark
    ? {
        axisLabel: p['--pm-text-muted'],
        legend: p['--pm-text-secondary'],
        axisLine: p['--pm-border-veil'],
        splitLine: p['--pm-hover'],
        tooltipBg: p['--pm-elevated'],
        tooltipBorder: p['--pm-border-veil'],
        tooltipText: p['--pm-text-title'],
      }
    : {
        axisLabel: p['--pm-text-faint'],
        legend: p['--pm-text-dim'],
        axisLine: p['--pm-border-soft'],
        splitLine: p['--pm-border'],
        tooltipBg: p['--pm-elevated'],
        tooltipBorder: p['--pm-border-soft'],
        tooltipText: p['--pm-text'],
      }
}

/** Headline numbers: 万/亿 for zh, K/M/B otherwise. One decimal, no trailing .0. */
function formatCompact(n: number, locale: string): string {
  const trim = (v: number) => String(Math.round(v * 10) / 10)
  if (locale === 'zh') {
    if (n >= 1e8) return `${trim(n / 1e8)}亿`
    if (n >= 1e4) return `${trim(n / 1e4)}万`
  } else {
    if (n >= 1e9) return `${trim(n / 1e9)}B`
    if (n >= 1e6) return `${trim(n / 1e6)}M`
    if (n >= 1e3) return `${trim(n / 1e3)}K`
  }
  return String(n)
}

/** 命中率 0-1 → 「93.6%」；null（无样本）→ 「—」，绝不显示成 0%。 */
function formatPercent(rate: number | null): string {
  if (rate === null) return '—'
  return `${String(Math.round(rate * 1000) / 10)}%`
}

/** 延迟 ms → 亚秒级「850 ms」、秒级「2.35 s」；null（无样本）→ 「—」。 */
function formatLatency(ms: number | null): string {
  if (ms === null) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(2)} s`
}

/** 生成速度 tok/s → 「42.5 tok/s」；null → 「—」。 */
function formatSpeed(tps: number | null): string {
  return tps === null ? '—' : `${tps.toFixed(1)} tok/s`
}

function StatisticsPage(): React.ReactElement {
  const { t, locale } = useTranslation()
  const isDark = useThemeMode() === 'dark'
  const [loading, setLoading] = useState(true)
  const [range, setRange] = useState<RangeValue>(DEFAULT_RANGE)
  const [analytics, setAnalytics] = useState<UsageAnalytics | null>(null)
  /** 本次加载失败（2026-12-22）：与「没有数据」分开渲染。 */
  const [loadError, setLoadError] = useState<{ error: unknown } | null>(null)
  /** 已有旧数据在屏、新范围的数据还在路上：面板调暗作为指示（不退回骨架屏——
   *  换个时间范围就把整页清空，读数对比反而被打断）。 */
  const [refreshing, setRefreshing] = useState(false)
  /** 重试令牌：失败态的「重试」 bump 它，effect 原样重跑。 */
  const [reloadToken, setReloadToken] = useState(0)
  const hasAnalyticsRef = useRef(false)
  useEffect(() => {
    hasAnalyticsRef.current = analytics != null
  }, [analytics])

  useEffect(() => {
    let cancelled = false
    // 首载走骨架屏；换范围时旧数据留屏、只调暗。
    if (hasAnalyticsRef.current) setRefreshing(true)
    else setLoading(true)
    setLoadError(null)
    window.electronAPI
      .getUsageAnalytics(range === ALL_RANGE ? null : range)
      .then((data) => {
        if (cancelled) return
        setAnalytics(data)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setLoadError({ error: err })
      })
      .finally(() => {
        if (cancelled) return
        setLoading(false)
        setRefreshing(false)
      })
    return () => {
      cancelled = true
    }
  }, [range, reloadToken])

  const volume = analytics?.volume
  const cache = analytics?.cache
  const performanceStats = analytics?.performance
  const script = analytics?.script
  const tools = analytics?.tools

  const hasData =
    !!analytics &&
    (() => {
      if (cache && cache.overall.samples > 0) return true
      if (performanceStats && performanceStats.overall.requests > 0) return true
      if (tools && tools.totalCalls > 0) return true
      if (volume) {
        for (const h of volume.hourly) if (h.inputTokens > 0 || h.outputTokens > 0) return true
        for (const d of volume.daily) if (d.inputTokens > 0 || d.outputTokens > 0) return true
        for (const m of volume.monthly) if (m.inputTokens > 0 || m.outputTokens > 0) return true
      }
      return false
    })()

  const totalInput = volume ? volume.monthly.reduce((s, m) => s + m.inputTokens, 0) : 0
  const totalOutput = volume ? volume.monthly.reduce((s, m) => s + m.outputTokens, 0) : 0
  const outputColor = isDark ? OUTPUT_COLOR.dark : OUTPUT_COLOR.light
  const inputColor = isDark ? INPUT_COLOR.dark : INPUT_COLOR.light
  const cachedColor = isDark ? CACHED_COLOR.dark : CACHED_COLOR.light

  const scriptCalls = tools?.top.find((row) => row.name === 'script')?.calls ?? 0
  const scriptKnown = script?.knownCalls ?? 0

  // 图表数据必须 useMemo（2026-12-18 tooltip 快速消失）：内联 .map 每次渲染都铸
  // 新数组，ChartSection/HitRateChart 的 effect（deps 含 data）随之次次重跑，
  // setOption(notMerge) 会把悬停中的 tooltip 打掉——而本页坐在 AppLayout 之下，
  // App 侧任何状态变化（另一会话流式 ~12.5Hz、侧栏灯、popout/后台事件）都会
  // 级联重渲染到这里。引用钉住后 setOption 只在数据/主题真正变化时跑。
  const volumeCharts = useMemo(
    () =>
      volume
        ? {
            hourly: volume.hourly.map((d) => ({
              label: d.time.slice(11, 16),
              output: d.outputTokens,
              cached: d.cachedTokens ?? 0,
              uncached: Math.max(0, d.inputTokens - (d.cachedTokens ?? 0)),
            })),
            daily: volume.daily.map((d) => ({
              label: d.date.slice(5),
              output: d.outputTokens,
              cached: d.cachedTokens ?? 0,
              uncached: Math.max(0, d.inputTokens - (d.cachedTokens ?? 0)),
            })),
            monthly: volume.monthly.map((d) => ({
              label: d.month,
              output: d.outputTokens,
              cached: d.cachedTokens ?? 0,
              uncached: Math.max(0, d.inputTokens - (d.cachedTokens ?? 0)),
            })),
          }
        : null,
    [volume],
  )
  const hitRateData = useMemo(
    () => cache?.daily.map((d) => ({ label: d.date.slice(5), rate: d.hitRate })) ?? [],
    [cache],
  )

  return (
    <CenteredPage>
      {loadError ? (
        <LoadErrorState error={loadError.error} onRetry={() => setReloadToken((n) => n + 1)} style={{ paddingTop: 48 }} />
      ) : loading ? (
        // 按页面自己的形状占位：四个数字块 + 一张图——数据落地时不跳。
        <Skeleton label={t('common.loading')} style={{ paddingTop: 24 }}>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 48 }}>
            {[0, 1, 2, 3].map((i) => (
              <div key={i}>
                <SkeletonBar width={72} height={12} />
                <SkeletonBar width={96} height={26} style={{ marginTop: 6 }} />
              </div>
            ))}
          </div>
          <SkeletonBar height={260} style={{ marginTop: 40 }} />
        </Skeleton>
      ) : !hasData ? (
        <EmptyState title={t('statisticsDrawer.noData')} style={{ paddingTop: 48 }} />
      ) : (
        <div
          data-statistics-refreshing={refreshing ? '' : undefined}
          aria-busy={refreshing || undefined}
          style={{ display: 'flex', flexDirection: 'column', gap: 40, paddingBottom: 24, opacity: refreshing ? 0.55 : 1, transition: 'opacity 0.16s ease' }}
        >
          {/* 累计口径说明（PLAN-parallel-experts L14）：token_usage 不随会话删除，
              否则「删了会话数字没变」会一直被当 bug 报回来。 */}
          <div>
            <div style={{ display: 'flex', alignItems: 'flex-end', gap: 48 }}>
              <StatBlock label={t('statisticsDrawer.outputLabel')} value={formatCompact(totalOutput, locale)} dot={outputColor} />
              <StatBlock label={t('statisticsDrawer.inputLabel')} value={formatCompact(totalInput, locale)} dot={inputColor} />
              <StatBlock label={t('statisticsDrawer.totalLabel')} value={formatCompact(totalOutput + totalInput, locale)} dot={null} />
              <StatBlock
                label={t('statisticsDrawer.cacheHitLabel')}
                value={formatPercent(cache?.overall.hitRate ?? null)}
                dot={cachedColor}
                sub={cache && cache.overall.samples > 0 ? t('statisticsDrawer.cacheSamples', { count: cache.overall.samples }) : undefined}
              />
            </div>
            <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 16 }}>
              {t('statisticsDrawer.cumulativeNote')}
            </Text>
          </div>

          <ChartSection
            title={t('statisticsDrawer.hourlyTitle')}
            data={volumeCharts!.hourly}
            outputLabel={t('statisticsDrawer.outputLabel')}
            cachedLabel={t('statisticsDrawer.cachedInputLabel')}
            uncachedLabel={t('statisticsDrawer.uncachedInputLabel')}
            totalLabel={t('statisticsDrawer.tooltipTotalLabel')}
            locale={locale}
            isDark={isDark}
          />
          <ChartSection
            title={t('statisticsDrawer.dailyTitle')}
            data={volumeCharts!.daily}
            outputLabel={t('statisticsDrawer.outputLabel')}
            cachedLabel={t('statisticsDrawer.cachedInputLabel')}
            uncachedLabel={t('statisticsDrawer.uncachedInputLabel')}
            totalLabel={t('statisticsDrawer.tooltipTotalLabel')}
            locale={locale}
            isDark={isDark}
          />
          <ChartSection
            title={t('statisticsDrawer.monthlyTitle')}
            data={volumeCharts!.monthly}
            outputLabel={t('statisticsDrawer.outputLabel')}
            cachedLabel={t('statisticsDrawer.cachedInputLabel')}
            uncachedLabel={t('statisticsDrawer.uncachedInputLabel')}
            totalLabel={t('statisticsDrawer.tooltipTotalLabel')}
            locale={locale}
            isDark={isDark}
          />

          {/* ── Range 切换器：只作用于下面四个板块 ── */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
              {t('statisticsDrawer.rangeLabel')}
            </Text>
            <Segmented
              value={range}
              onChange={(v) => setRange(v as RangeValue)}
              size="small"
              options={[
                { label: t('statisticsDrawer.range7'), value: 7 },
                { label: t('statisticsDrawer.range30'), value: 30 },
                { label: t('statisticsDrawer.rangeAll'), value: ALL_RANGE },
              ]}
            />
          </div>

          {/* ── 缓存效率 ── */}
          <section>
            <Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
              {t('statisticsDrawer.cacheSectionTitle')}
            </Title>
            {cache && cache.overall.samples > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                <HitRateChart
                  title={t('statisticsDrawer.cacheDailyTitle')}
                  data={hitRateData}
                  isDark={isDark}
                />
                <div>
                  <Text strong style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 8 }}>
                    {t('statisticsDrawer.cacheByModelTitle')}
                  </Text>
                  <div>
                    <GridRow
                      grid={MODEL_GRID}
                      header
                      cells={[
                        '',
                        t('statisticsDrawer.cacheInputCol'),
                        t('statisticsDrawer.cacheCachedCol'),
                        t('statisticsDrawer.cacheHitCol'),
                        t('statisticsDrawer.cacheSamplesCol'),
                      ]}
                    />
                    {cache.byProfile.map((row) => (
                      <GridRow
                        key={row.profileId ?? 'unknown'}
                        grid={MODEL_GRID}
                        cells={[
                          row.name || t('statisticsDrawer.unknownModel'),
                          formatCompact(row.inputTokens, locale),
                          formatCompact(row.cachedTokens, locale),
                          formatPercent(row.hitRate),
                          String(row.samples),
                        ]}
                      />
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
                {t('statisticsDrawer.cacheEmpty')}
              </Text>
            )}
            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginTop: 12 }}>
              {t('statisticsDrawer.cacheNote')}
            </Text>
          </section>

          {/* ── 输出性能 ── */}
          <section>
            <Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
              {t('statisticsDrawer.performanceSectionTitle')}
            </Title>
            {performanceStats && performanceStats.overall.requests > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 24 }}>
                  <StatBlock label={t('statisticsDrawer.performanceRequestsLabel')} value={String(performanceStats.overall.requests)} dot={null} />
                  <StatBlock label={t('statisticsDrawer.performanceTtftLabel')} value={formatLatency(performanceStats.overall.avgTtftMs)} dot={null} />
                  <StatBlock label={t('statisticsDrawer.performanceSpeedLabel')} value={formatSpeed(performanceStats.overall.tokensPerSecond)} dot={null} />
                  <StatBlock label={t('statisticsDrawer.performanceDurationLabel')} value={formatLatency(performanceStats.overall.avgDurationMs)} dot={null} />
                </div>
                <div>
                  <Text strong style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 8 }}>
                    {t('statisticsDrawer.cacheByModelTitle')}
                  </Text>
                  <div>
                    <GridRow
                      grid={MODEL_GRID}
                      header
                      cells={[
                        t('statisticsDrawer.performanceModelCol'),
                        t('statisticsDrawer.performanceRequestsCol'),
                        t('statisticsDrawer.performanceTtftCol'),
                        t('statisticsDrawer.performanceSpeedCol'),
                        t('statisticsDrawer.performanceOutputCol'),
                      ]}
                    />
                    {performanceStats.byProfile.map((row) => (
                      <GridRow
                        key={row.profileId ?? 'unknown'}
                        grid={MODEL_GRID}
                        cells={[
                          row.name || t('statisticsDrawer.unknownModel'),
                          String(row.requests),
                          formatLatency(row.avgTtftMs),
                          formatSpeed(row.tokensPerSecond),
                          formatCompact(row.outputTokens, locale),
                        ]}
                      />
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
                {t('statisticsDrawer.performanceEmpty')}
              </Text>
            )}
            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginTop: 12 }}>
              {t('statisticsDrawer.performanceNote')}
            </Text>
          </section>

          {/* ── Script ROI ── */}
          <section>
            <Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
              {t('statisticsDrawer.scriptSectionTitle')}
            </Title>
            {script && script.knownCalls > 0 ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 24 }}>
                <StatBlock label={t('statisticsDrawer.scriptCallsLabel')} value={String(scriptCalls)} dot={null} />
                <StatBlock label={t('statisticsDrawer.scriptKnownLabel')} value={String(scriptKnown)} dot={null} />
                <StatBlock label={t('statisticsDrawer.scriptBatchedLabel')} value={String(script.batchedCalls)} dot={null} />
                <StatBlock label={t('statisticsDrawer.scriptSingleLabel')} value={String(script.singleOpCalls)} dot={null} />
                <StatBlock label={t('statisticsDrawer.scriptOpsLabel')} value={String(script.opsPacked)} dot={null} />
                <StatBlock label={t('statisticsDrawer.scriptSavedLabel')} value={String(script.roundTripsSaved)} dot={null} />
                <StatBlock
                  label={t('statisticsDrawer.scriptEstTokensLabel')}
                  value={formatCompact(script.roundTripsSaved * EST_OUTPUT_TOKENS_PER_ROUND_TRIP, locale)}
                  dot={null}
                />
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
                {t('statisticsDrawer.scriptEmpty')}
              </Text>
            )}
            <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginTop: 12 }}>
              {t('statisticsDrawer.scriptEstTokensNote')}
            </Text>
          </section>

          {/* ── 工具使用榜 ── */}
          <section>
            <Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
              {t('statisticsDrawer.toolsSectionTitle')}
            </Title>
            {tools && tools.totalCalls > 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
                <ToolGridRow
                  header
                  cells={[
                    t('statisticsDrawer.toolsNameCol'),
                    t('statisticsDrawer.toolsCallsCol'),
                    t('statisticsDrawer.toolsRejectedCol'),
                    t('statisticsDrawer.toolsErrorsCol'),
                    t('statisticsDrawer.toolsErrorRateCol'),
                  ]}
                />
                {tools.top.slice(0, TOOLS_MAX_ROWS).map((row) => (
                  <ToolGridRow
                    key={row.name}
                    cells={[
                      row.name,
                      String(row.calls),
                      String(row.rejected),
                      String(row.errors),
                      formatPercent(row.calls > 0 ? row.errors / row.calls : null),
                    ]}
                  />
                ))}
                {tools.top.length > TOOLS_MAX_ROWS && (
                  <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, marginTop: 8 }}>
                    {t('statisticsDrawer.toolsMore', { count: tools.top.length - TOOLS_MAX_ROWS })}
                  </Text>
                )}
                <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginTop: 12 }}>
                  {t('statisticsDrawer.toolsNote')}
                </Text>
              </div>
            ) : (
              <Text type="secondary" style={{ fontSize: FONT_SIZE.sm }}>
                {t('statisticsDrawer.toolsEmpty')}
              </Text>
            )}
          </section>
        </div>
      )}
    </CenteredPage>
  )
}

/** ZCode's headline style: a small dot-labelled caption over a big baseline
 *  number. `dot: null` is the untyped total (no swatch). `sub` renders INLINE
 *  in the caption line（命中率的样本数）——绝不能垫在数值下方：本行四个块靠
 *  flex-end 底对齐取得数值同基线，任何块多出一行都会把自己的数值抬高。 */
function StatBlock({ label, value, dot, sub }: { label: string; value: string; dot: string | null; sub?: string }): React.ReactElement {
  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--pm-text-muted)', marginBottom: 6 }}>
        {dot && <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot, flexShrink: 0 }} />}
        <span style={{ flexShrink: 0 }}>{label}</span>
        {sub && <span style={{ ...TABULAR_NUMS }}>· {sub}</span>}
      </div>
      <div style={{ fontSize: 24, fontWeight: 600, lineHeight: 1.25, color: 'var(--pm-text)', fontVariantNumeric: 'tabular-nums' }}>{value}</div>
    </div>
  )
}

// --- Token Volume Chart Section (echarts stacked bars) ---

interface ChartSectionProps {
  title: string
  data: Array<{ label: string; output: number; cached: number; uncached: number }>
  outputLabel: string
  cachedLabel: string
  uncachedLabel: string
  totalLabel: string
  locale: string
  isDark: boolean
}

// React.memo：props 全是稳定引用（useMemo 数据 + 字符串 + 布尔）后，无关的
// 上游重渲染在组件门口就停住——echarts 实例与 effect 完全不被打扰。
const ChartSection = React.memo(function ChartSection({ title, data, outputLabel, cachedLabel, uncachedLabel, totalLabel, locale, isDark }: ChartSectionProps): React.ReactElement {
  const chartRef = useRef<HTMLDivElement>(null)
  const instanceRef = useRef<echarts.EChartsType | null>(null)

  useEffect(() => {
    if (!chartRef.current) return
    // No theme argument: the instance stays themeless for its whole life and
    // every colour below re-applies through setOption on a mode flip.
    if (!instanceRef.current) {
      instanceRef.current = echarts.init(chartRef.current)
    }
    const chrome = chartChrome(isDark)
    const labels = data.map((d) => d.label)
    const seriesColor = (key: 'output' | 'cached' | 'uncached') =>
      key === 'output' ? (isDark ? OUTPUT_COLOR.dark : OUTPUT_COLOR.light) : key === 'cached' ? (isDark ? CACHED_COLOR.dark : CACHED_COLOR.light) : isDark ? INPUT_COLOR.dark : INPUT_COLOR.light

    instanceRef.current.setOption(
      {
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          axisPointer: { type: 'shadow' },
          formatter: (params: unknown) =>
            buildVolumeTooltipHtml(params, {
              totalLabel,
              locale,
              dividerColor: chrome.tooltipBorder,
            }),
          backgroundColor: chrome.tooltipBg,
          borderColor: chrome.tooltipBorder,
          borderWidth: 1,
          textStyle: { color: chrome.tooltipText, fontSize: 12 },
        },
        legend: {
          data: [outputLabel, cachedLabel, uncachedLabel],
          selectedMode: false,
          icon: 'circle',
          itemWidth: 8,
          itemHeight: 8,
          itemGap: 16,
          textStyle: { color: chrome.legend, fontSize: 12 },
          right: 0,
          top: 0,
        },
        grid: { left: 48, right: 8, top: 36, bottom: 24 },
        xAxis: {
          type: 'category',
          data: labels,
          axisLabel: { fontSize: 11, color: chrome.axisLabel },
          axisLine: { lineStyle: { color: chrome.axisLine } },
          axisTick: { alignWithLabel: true },
        },
        yAxis: {
          type: 'value',
          axisLabel: { fontSize: 11, color: chrome.axisLabel },
          splitLine: { lineStyle: { color: chrome.splitLine } },
        },
        series: (['output', 'cached', 'uncached'] as const).map((key, idx, arr) => ({
          name: key === 'output' ? outputLabel : key === 'cached' ? cachedLabel : uncachedLabel,
          type: 'bar',
          stack: 'tokens',
          data: data.map((d) => d[key]),
          itemStyle: { color: seriesColor(key), borderRadius: idx === arr.length - 1 ? [3, 3, 0, 0] : 0 },
          barCategoryGap: '20%',
        })),
      },
      true,
    )

    const handleResize = () => instanceRef.current?.resize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [data, outputLabel, cachedLabel, uncachedLabel, totalLabel, locale, isDark])

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      instanceRef.current?.dispose()
      instanceRef.current = null
    }
  }, [])

  return (
    <div>
      <Title level={5} style={{ marginTop: 0, marginBottom: 16 }}>
        {title}
      </Title>
      <div ref={chartRef} style={{ width: '100%', height: 250 }} />
    </div>
  )
})

// --- Daily cache hit-rate line chart ---

const HitRateChart = React.memo(function HitRateChart({ title, data, isDark }: { title: string; data: Array<{ label: string; rate: number | null }>; isDark: boolean }): React.ReactElement {
  const chartRef = useRef<HTMLDivElement>(null)
  const instanceRef = useRef<echarts.EChartsType | null>(null)

  useEffect(() => {
    if (!chartRef.current) return
    if (!instanceRef.current) {
      instanceRef.current = echarts.init(chartRef.current)
    }
    const chrome = chartChrome(isDark)
    instanceRef.current.setOption(
      {
        backgroundColor: 'transparent',
        tooltip: {
          trigger: 'axis',
          valueFormatter: (v: number) => (typeof v === 'number' && v > 0 ? `${Math.round(v * 10) / 10}%` : '—'),
          backgroundColor: chrome.tooltipBg,
          borderColor: chrome.tooltipBorder,
          borderWidth: 1,
          textStyle: { color: chrome.tooltipText, fontSize: 12 },
        },
        grid: { left: 48, right: 8, top: 16, bottom: 24 },
        xAxis: {
          type: 'category',
          data: data.map((d) => d.label),
          axisLabel: { fontSize: 11, color: chrome.axisLabel },
          axisLine: { lineStyle: { color: chrome.axisLine } },
          axisTick: { alignWithLabel: true },
        },
        yAxis: {
          type: 'value',
          min: 0,
          max: 100,
          axisLabel: { fontSize: 11, color: chrome.axisLabel, formatter: '{value}%' },
          splitLine: { lineStyle: { color: chrome.splitLine } },
        },
        series: [
          {
            type: 'line',
            data: data.map((d) => (d.rate === null ? null : Math.round(d.rate * 1000) / 10)),
            connectNulls: false,
            symbol: 'circle',
            symbolSize: 5,
            itemStyle: { color: isDark ? CACHED_COLOR.dark : CACHED_COLOR.light },
            lineStyle: { width: 1.5, color: isDark ? CACHED_COLOR.dark : CACHED_COLOR.light },
          },
        ],
      },
      true,
    )

    const handleResize = () => instanceRef.current?.resize()
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [data, isDark])

  useEffect(() => {
    return () => {
      instanceRef.current?.dispose()
      instanceRef.current = null
    }
  }, [])

  return (
    <div>
      <Text type="secondary" style={{ fontSize: FONT_SIZE.sm, display: 'block', marginBottom: 8 }}>
        {title}
      </Text>
      <div ref={chartRef} style={{ width: '100%', height: 180 }} />
    </div>
  )
})

// --- hand-rolled table rows (by-model / tool ranking) ---

const MODEL_GRID = 'minmax(0, 2fr) repeat(4, minmax(0, 1fr))'
const TOOL_GRID = 'minmax(0, 2fr) repeat(4, minmax(0, 1fr))'

function GridRow({ cells, grid, header }: { cells: string[]; grid: string; header?: boolean }): React.ReactElement {
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: grid,
        columnGap: 12,
        padding: '6px 0',
        borderBottom: '1px solid var(--pm-border-hairline)',
        ...(header ? { fontSize: FONT_SIZE.sm, color: 'var(--pm-text-muted)' } : { fontSize: FONT_SIZE.sm, color: 'var(--pm-text)' }),
        ...TABULAR_NUMS,
      }}
    >
      {cells.map((cell, i) => (
        <div key={i} style={{ textAlign: i === 0 ? 'left' : 'right', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {cell}
        </div>
      ))}
    </div>
  )
}

function ToolGridRow({ cells, header }: { cells: string[]; header?: boolean }): React.ReactElement {
  return <GridRow cells={cells} grid={TOOL_GRID} header={header} />
}

export default StatisticsPage
