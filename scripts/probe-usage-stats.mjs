/**
 * Real-browser render of the usage statistics page (用量统计) in BOTH themes.
 * History: the old page painted the same light-mode series (near-black #1d1d1f
 * output, #d4d4d4 input) in dark mode and inited echarts' built-in 'dark'
 * theme, whose own #100c2a background showed as three navy blocks on the
 * #141414 ground — "深色模式下的用量统计有点丑". The page now borrows the app's
 * own semantic tokens (warn orange output; cached and uncached input share the
 * link blue family in two shades, with their dark rungs; no private chart
 * palette) plus explicit per-mode chrome.
 *
 * 2026-12-16 回检面板升级：页面改拉 `getUsageAnalytics`（volume + 缓存效率 +
 * script ROI + 工具榜），token 柱图从双序列（输出/输入）变三序列（输出/缓存
 * 命中输入/未命中输入），新增命中率折线、按模型表、ROI 统计卡、工具榜与
 * Range 切换器。本探针照旧挂真页面 + fixture，逐相断言：无主题底色泄漏、
 * 三序列配色与堆叠圆角、命中率为「—」的空档形态、头部四汇总块的圆点色、
 * Range 切换真的带着 windowDays=7 重拉。jsdom 没有 canvas，这些只能在真
 * 浏览器里看。
 *
 * Usage: node scripts/probe-usage-stats.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const SHOTS = process.env.PM_SHOT_DIR ?? join(tmpdir(), 'pm-usage-stats-shots')
mkdirSync(SHOTS, { recursive: true })

const results = []
function check(name, pass, detail) {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ── Fixture: cumulative monthly sums land in the 万 range so the headline
// exercises the zh compaction (…45789 → 2345.8万 rung, verified against the
// same arithmetic recomputed here). ──
const MONTHS = Array.from({ length: 11 }, (_, i) => ({
  month: i < 3 ? `2025-${String(i + 10).padStart(2, '0')}` : `2026-${String(i - 2).padStart(2, '0')}`,
  inputTokens: 100000 + i * 1000,
  outputTokens: 50000 + i * 5000,
  cachedTokens: Math.round((100000 + i * 1000) * 0.65),
}))
MONTHS.push({ month: '2026-09', inputTokens: 22245789, outputTokens: 8310432, cachedTokens: 14459763 })
const TOTAL_IN = MONTHS.reduce((s, m) => s + m.inputTokens, 0)
const TOTAL_OUT = MONTHS.reduce((s, m) => s + m.outputTokens, 0)
const compactZh = (n) => {
  const trim = (v) => String(Math.round(v * 10) / 10)
  if (n >= 1e8) return `${trim(n / 1e8)}亿`
  if (n >= 1e4) return `${trim(n / 1e4)}万`
  return String(n)
}

const VOLUME_DATA = {
  hourly: Array.from({ length: 12 }, (_, i) => ({
    time: `2026-09-20 ${String(i + 8).padStart(2, '0')}:00`,
    inputTokens: i === 3 ? 0 : 40000 + i * 9000,
    outputTokens: i === 3 ? 0 : 8000 + i * 1200,
    cachedTokens: i === 3 ? 0 : Math.round((40000 + i * 9000) * 0.7),
  })),
  daily: Array.from({ length: 7 }, (_, i) => ({
    date: `2026-09-${14 + i}`,
    inputTokens: 300000 + i * 45000,
    outputTokens: 60000 + i * 8000,
    cachedTokens: Math.round((300000 + i * 45000) * 0.68),
  })),
  monthly: MONTHS,
}

const ANALYTICS_DATA = {
  volume: VOLUME_DATA,
  cache: {
    overall: { inputTokens: 123000, cachedTokens: 98400, samples: 57, hitRate: 0.8 },
    daily: Array.from({ length: 6 }, (_, i) => ({
      date: `2026-09-${14 + i}`,
      inputTokens: 200000 + i * 9000,
      cachedTokens: Math.round((200000 + i * 9000) * (0.7 + i * 0.03)),
      samples: 8 + i,
      hitRate: 0.7 + i * 0.03,
    })),
    byProfile: [
      { profileId: 'p1', name: 'GLM', inputTokens: 90000, cachedTokens: 75000, samples: 30, hitRate: 0.8333333 },
      { profileId: null, name: '', inputTokens: 33000, cachedTokens: 23400, samples: 27, hitRate: 0.7090909 },
    ],
  },
  script: { knownCalls: 12, singleOpCalls: 3, batchedCalls: 9, opsPacked: 58, roundTripsSaved: 46, daily: [{ date: '2026-09-19', calls: 5, ops: 24 }] },
  tools: {
    totalCalls: 210,
    totalErrors: 6,
    totalRejected: 4,
    top: [
      { name: 'script', calls: 45, errors: 2, rejected: 0 },
      { name: 'read', calls: 38, errors: 0, rejected: 0 },
      { name: 'shell.exec', calls: 30, errors: 3, rejected: 4 },
    ],
  },
}
const ANALYTICS_EMPTY = {
  volume: {
    hourly: [{ time: '2026-09-20 08:00', inputTokens: 0, outputTokens: 0, cachedTokens: 0 }],
    daily: [{ date: '2026-09-20', inputTokens: 0, outputTokens: 0, cachedTokens: 0 }],
    monthly: [{ month: '2026-09', inputTokens: 0, outputTokens: 0, cachedTokens: 0 }],
  },
  cache: { overall: { inputTokens: 0, cachedTokens: 0, samples: 0, hitRate: null }, daily: [], byProfile: [] },
  script: { knownCalls: 0, singleOpCalls: 0, batchedCalls: 0, opsPacked: 0, roundTripsSaved: 0, daily: [] },
  tools: { totalCalls: 0, totalErrors: 0, totalRejected: 0, top: [] },
}

const HARNESS = `
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { setThemeMode } from './src/renderer/src/theme/mode'
installThemeVars()
import { createRoot } from 'react-dom/client'
import { ConfigProvider, theme as antdTheme } from 'antd'
import * as echarts from 'echarts'
import StatisticsPage from './src/renderer/src/components/layout/StatisticsPage'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'

const FIXTURES = { data: ${JSON.stringify(ANALYTICS_DATA)}, empty: ${JSON.stringify(ANALYTICS_EMPTY)} }
window.__calls = []
window.electronAPI = {
  getUsageAnalytics: (windowDays) => {
    window.__calls.push(windowDays)
    return Promise.resolve(FIXTURES[window.__fixture ?? 'data'])
  },
}

function Harness({ mode }) {
  return (
    <ConfigProvider theme={{
      token: { fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" },
      algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
    }}>
      <TranslationProvider initialLocale="zh">
        <div style={{ width: 808, margin: '0 auto' }}>
          <StatisticsPage />
        </div>
      </TranslationProvider>
    </ConfigProvider>
  )
}

const root = createRoot(document.getElementById('app'))
window.__echarts = echarts
window.__render = (mode, fixture) => {
  window.__fixture = fixture
  setThemeMode(mode)
  applyThemeAttr(mode)
  // key 换新强制卸载重挂：同一组件复用会保留上一相位的 state，
  // 而 getUsageAnalytics 的 effect 依赖 [range]，不换挂不会重新 fetch。
  root.render(<Harness key={mode + fixture} mode={mode} />)
}
window.__render('light', 'empty')
`

const OUT = join(tmpdir(), `pm-usage-stats-${process.pid}.js`)
await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx' },
  outfile: OUT,
  bundle: true,
  format: 'iife',
  platform: 'browser',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.css': 'text', '.ttf': 'text', '.woff': 'text', '.woff2': 'text' },
  logLevel: 'warning',
})

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 960, height: 2400 }, deviceScaleFactor: 2 })
page.on('pageerror', (e) => console.error('[pageerror]', e.message))
const PAGE = '<!doctype html><html><body style="margin:0"><div id="app"></div></body></html>'
await page.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
await page.goto('http://pm-probe.local/')
await page.addScriptTag({ path: OUT })

// ── Phase 0: empty data still reads as 暂无数据, no chart canvases ──
await page.waitForFunction(
  () => {
    const empty = [...document.querySelectorAll('.ant-empty-description')].some((el) => el.textContent?.includes('暂无数据'))
    return empty
  },
  null,
  { timeout: 15000 },
)
check('空数据分支仍是 暂无数据（不渲染图表）', (await page.locator('canvas').count()) === 0)

// volume 三图 + 命中率折线 = 4 张
const CHARTS_READY = () => document.querySelectorAll('div[_echarts_instance_]').length === 4

/** Read one chart's live echarts option off its _echarts_instance_ dom. */
const readOption = (page, index) =>
  page.evaluate((i) => {
    const el = document.querySelectorAll('div[_echarts_instance_]')[i]
    return window.__echarts.getInstanceByDom(el).getOption()
  }, index)

/** The headline StatBlock values are the only tabular-nums divs at 24px (table
 *  rows are also tabular-nums but 12px); walk up one parent for the block.
 *  slice(0,4)：Script ROI 的统计卡同是 24px tabular-nums StatBlock，但排在
 *  头部行之后——头部四块恒为前四个。同时带出数值块的 top，供基线对齐钉用。 */
const readHeader = (page) =>
  page.evaluate(() => {
    const values = [...document.querySelectorAll('div')].filter((d) => d.style.fontVariantNumeric === 'tabular-nums' && d.style.fontSize === '24px')
    return values.slice(0, 4).map((v) => {
      const block = v.parentElement
      const dot = block.querySelector('span[style*="border-radius"]')
      return { text: block.textContent, dot: dot ? getComputedStyle(dot).backgroundColor : null, top: v.getBoundingClientRect().top }
    })
  })

const groundColor = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('div[style*="var(--pm-bg)"]')
    return el ? getComputedStyle(el).backgroundColor : null
  })

// ── Phase 1: light, with data ──
await page.evaluate(() => window.__render('light', 'data'))
await page.waitForFunction(CHARTS_READY, null, { timeout: 15000 })

const lightHourly = await readOption(page, 0)
check(
  '浅色：echarts 无主题底色（transparent，不是 dark 主题的 #100c2a）',
  lightHourly.backgroundColor === 'transparent' || lightHourly.backgroundColor === undefined,
  JSON.stringify(lightHourly.backgroundColor),
)
check(
  '浅色：三序列复用应用语义色 输出=warn 橙 / 缓存=link-soft 浅蓝 / 未命中=link 蓝',
  lightHourly.series[0].itemStyle.color === '#d46b08' && lightHourly.series[1].itemStyle.color === '#69b1ff' && lightHourly.series[2].itemStyle.color === '#1677ff',
  JSON.stringify(lightHourly.series.map((s) => s.itemStyle.color)),
)
check(
  '浅色：堆叠顺序 输出在下、缓存居中、未命中输入（圆角顶 [3,3,0,0]）在上',
  Array.isArray(lightHourly.series[2].itemStyle.borderRadius) &&
    lightHourly.series[2].itemStyle.borderRadius.join(',') === '3,3,0,0' &&
    lightHourly.series[0].name === '输出 Token' &&
    lightHourly.series[1].name === '缓存命中输入' &&
    lightHourly.series[2].name === '未命中输入',
  JSON.stringify({ order: lightHourly.series.map((s) => s.name), radius: lightHourly.series[2].itemStyle.borderRadius }),
)
check('浅色：图例三系列', lightHourly.legend[0].data.length === 3, JSON.stringify(lightHourly.legend[0].data))
check(
  '浅色：坐标轴/网格线是浅色 chrome',
  lightHourly.xAxis[0].axisLabel.color === '#999999' && lightHourly.yAxis[0].splitLine.lineStyle.color === '#d9d9d9',
  JSON.stringify({ label: lightHourly.xAxis[0].axisLabel.color, split: lightHourly.yAxis[0].splitLine.lineStyle.color }),
)
check(
  '浅色：旧配色（#1d1d1f/#d4d4d4）不再出现在任何系列',
  !JSON.stringify(lightHourly).includes('#1d1d1f') && !JSON.stringify(lightHourly).includes('"#d4d4d4"'),
)

const lightHitRate = await readOption(page, 3)
check(
  '浅色：命中率折线 y 轴 0-100 带 % 后缀、缓存浅蓝系列',
  lightHitRate.yAxis[0].max === 100 && lightHitRate.yAxis[0].axisLabel.formatter === '{value}%' && lightHitRate.series[0].itemStyle.color === '#69b1ff',
  JSON.stringify({ max: lightHitRate.yAxis[0].max, color: lightHitRate.series[0].itemStyle.color }),
)

const lightHead = await readHeader(page)
check(
  '浅色：头部四个汇总块（输出/输入/合计/缓存命中率）',
  lightHead.length === 4 && lightHead[0].text.includes('输出 Token') && lightHead[1].text.includes('输入 Token') && lightHead[2].text.includes('合计') && lightHead[3].text.includes('缓存命中率'),
  JSON.stringify(lightHead.map((b) => b.text)),
)
check(
  '浅色：汇总数值按 万 压缩且等于累计值；命中率 80% + 57 次请求',
  lightHead[0].text.includes(compactZh(TOTAL_OUT)) &&
    lightHead[1].text.includes(compactZh(TOTAL_IN)) &&
    lightHead[2].text.includes(compactZh(TOTAL_OUT + TOTAL_IN)) &&
    lightHead[3].text.includes('80%') &&
    lightHead[3].text.includes('57 次请求'),
  JSON.stringify({ expected: [compactZh(TOTAL_OUT), compactZh(TOTAL_IN), compactZh(TOTAL_OUT + TOTAL_IN)], got: lightHead.map((b) => b.text) }),
)
check(
  '浅色：汇总圆点与系列同色（warn / link，合计块无圆点，命中率=link-soft）',
  lightHead[0].dot === 'rgb(212, 107, 8)' && lightHead[1].dot === 'rgb(22, 119, 255)' && lightHead[2].dot === null && lightHead[3].dot === 'rgb(105, 177, 255)',
  JSON.stringify(lightHead.map((b) => b.dot)),
)
// 基线对齐钉：命中率块的样本数曾经垫在数值下方，把 80% 抬出基线（2026-12-16
// 用户实报「缓存命中率和输入 token 没有垂直对齐」）。sub 现在在标签行内，
// 四个数值块的 top 必须一致（0.5px 容差）。
const tops = lightHead.map((b) => b.top)
check('浅色：头部四数值块同基线（top 极差 ≤ 0.5px）', Math.max(...tops) - Math.min(...tops) <= 0.5, JSON.stringify(tops))
check('浅色：Range 切换器在屏（默认 30 天，首拉 windowDays=30）', (await page.locator('.ant-segmented').count()) === 1 && (await page.evaluate(() => window.__calls)) [0] === 30)
check('浅色：按模型表回退「未知模型」占位', (await page.getByText('未知模型').count()) >= 1)
check('浅色：Script ROI 统计卡（省 46 次往返 ≈ 3.9万）', (await page.getByText('省下往返').count()) >= 1 && (await page.getByText('3.9万').count()) >= 1)
check('浅色：工具榜 script 行 45 次调用', (await page.getByText('45').count()) >= 1)
check('浅色：工具榜拒绝列（shell.exec 4 次拒绝）', (await page.getByText('Rejected', { exact: false }).count()) >= 1 || (await page.locator('div').filter({ hasText: /^拒绝$/ }).count()) >= 1)
check('浅色：页面地面跟随 --pm-bg（#ffffff）', (await groundColor(page)) === 'rgb(255, 255, 255)', String(await groundColor(page)))

// Range 交互：切到 近 7 天 → 带 windowDays=7 重拉。（页面每次挂载都拉一次
// 30 天——初始 empty 渲染 + 本相 data 重挂，所以断言只认点击后的新调用。）
const callsBefore = await page.evaluate(() => window.__calls.length)
await page.getByText('近 7 天').click()
try {
  await page.waitForFunction(
    (n) => window.__calls.length > n && window.__calls[window.__calls.length - 1] === 7,
    callsBefore,
    { timeout: 5000 },
  )
  check('Range 切换真的带着 windowDays=7 重拉', true, JSON.stringify(await page.evaluate(() => window.__calls)))
} catch {
  const diag = await page.evaluate(() => ({
    calls: window.__calls,
    items: [...document.querySelectorAll('.ant-segmented-item')].map((el) => `${el.textContent}|${el.getAttribute('aria-checked')}`),
    inputs: [...document.querySelectorAll('.ant-segmented input')].map((el) => el.checked),
    segCount: document.querySelectorAll('.ant-segmented').length,
  }))
  check('Range 切换真的带着 windowDays=7 重拉', false, JSON.stringify(diag))
}

// echarts 的入场动画 ~1s，立即截图会拍到从零长起的中途帧。
await page.waitForTimeout(1400)
await page.screenshot({ path: join(SHOTS, 'light.png'), fullPage: true })

// ── Phase 2: dark (the user's complaint) ──
await page.evaluate(() => window.__render('dark', 'data'))
await page.waitForFunction(CHARTS_READY, null, { timeout: 15000 })

const darkHourly = await readOption(page, 0)
check(
  '深色：echarts 仍无主题底色（此前这里画出 #100c2a 深蓝块）',
  darkHourly.backgroundColor === 'transparent' || darkHourly.backgroundColor === undefined,
  JSON.stringify(darkHourly.backgroundColor),
)
check(
  '深色：三序列换深色语义色（warn 橙 / link-soft 亮蓝 / link 蓝）',
  darkHourly.series[0].itemStyle.color === '#d89614' && darkHourly.series[1].itemStyle.color === '#91caff' && darkHourly.series[2].itemStyle.color === '#4096ff',
  JSON.stringify(darkHourly.series.map((s) => s.itemStyle.color)),
)
check(
  '深色：坐标轴/网格线用暗色 chrome（白 alpha，不是浅色实灰）',
  darkHourly.xAxis[0].axisLabel.color === '#8c8c8c' && darkHourly.yAxis[0].splitLine.lineStyle.color === 'rgba(255, 255, 255, 0.08)',
  JSON.stringify({ label: darkHourly.xAxis[0].axisLabel.color, split: darkHourly.yAxis[0].splitLine.lineStyle.color }),
)
check('深色：图例文字是暗色 secondary', darkHourly.legend[0].textStyle.color === '#a6a6a6', String(darkHourly.legend[0].textStyle.color))
check('深色：旧配色（#1d1d1f/#d4d4d4）不再出现在任何系列', !JSON.stringify(darkHourly).includes('#1d1d1f') && !JSON.stringify(darkHourly).includes('"#d4d4d4"'))

const darkHead = await readHeader(page)
check(
  '深色：汇总圆点换深色语义亮档（warn / link / link-soft），数值不变',
  darkHead[0].dot === 'rgb(216, 150, 20)' &&
    darkHead[1].dot === 'rgb(64, 150, 255)' &&
    darkHead[3].dot === 'rgb(145, 202, 255)' &&
    darkHead[0].text.includes(compactZh(TOTAL_OUT)) &&
    darkHead[2].text.includes(compactZh(TOTAL_OUT + TOTAL_IN)),
  JSON.stringify(darkHead.map((b) => ({ text: b.text, dot: b.dot }))),
)
check('深色：页面地面跟随 --pm-bg（#141414）', (await groundColor(page)) === 'rgb(20, 20, 20)', String(await groundColor(page)))

// 像素取证：option 断言读的是 echarts 内部状态，读不出「画布上真的画了什么」。
// 深色相里第一张图的 canvas 左上角必须是透明（alpha 0），白色=有东西盖了地面。
const darkPixels = await page.evaluate(() => {
  const el = document.querySelectorAll('div[_echarts_instance_] canvas')[0]
  const d = el.getContext('2d').getImageData(5, 5, 1, 1).data
  return { rgba: [...d], cssBg: getComputedStyle(el).backgroundColor, parentBg: getComputedStyle(el.parentElement).backgroundColor }
})
check(
  '深色：图布左上角像素透明（不是白底）',
  darkPixels.rgba[3] === 0,
  JSON.stringify(darkPixels),
)

await page.waitForTimeout(1400)
await page.screenshot({ path: join(SHOTS, 'dark.png'), fullPage: true })

await browser.close()

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
console.log(`screenshots: ${SHOTS}/light.png, ${SHOTS}/dark.png`)
process.exit(failed.length > 0 ? 1 : 0)
