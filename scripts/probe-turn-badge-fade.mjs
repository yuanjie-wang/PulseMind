/**
 * Turn-elapsed badge linger probe (real Chromium).
 *
 * The report: 「执行中，已运行 X」消失时要带过渡动画 — when the turn settles,
 * `turnElapsedMs` turns null in ONE commit. The pre-2026-11-28 wiring gated the
 * badge block on that prop, so the row was ripped out of the DOM in the same
 * frame: a hard cut. The shipped contract is a linger:
 *
 *   prop non-null  →  opacity 1, reading follows the clock
 *   prop → null    →  frozen last reading, opacity transitions 1 → 0
 *                     (TURN_BADGE_FADE_MS = 260), block still occupying its row
 *   +260ms         →  unmount
 *   revived early  →  cleanup cancels the timer, opacity walks back to 1
 *
 * 2026-11-28 五刀 (user: 手动停止后【正在思考中，请稍候】还在): the manual stop
 * does NOT settle the turn — cancelLoop → pauseExecution parks it at
 * `awaiting_continue` and keeps `turnMs` alive (2026-09-29 ruling). So the same
 * prop stays non-null and two things used to lie at once: the placeholder kept
 * claiming the model was thinking, and the badge kept claiming 执行中 next to a
 * frozen stopwatch. Shipped:
 *
 *   park (status ∈ isWaitingOnUserStatus)  →  placeholder opacity 1→0 AND
 *     height 34→0 over the same 260ms (it collapses, it does not yank the
 *     「任务已暂停」 card upward by 34px), badge stays OPAQUE (no fade — the
 *     turn is alive) and its copy switches to 「已暂停，已运行 X」
 *
 * Source pins live in tests/turn-placeholder.test.ts + tests/turn-duration.test.ts;
 * this probe proves the part a source scan cannot: the painted numbers between
 * those commits.
 *
 * 2026-11-30 (user: 由 segment 替代时会有抖动): arriving output is a HAND-OFF, not
 * a disappearance — the new segment/assistant row is the same 34px row the
 * placeholder occupied, so the placeholder must leave in the SAME commit. Arm D
 * parks a live gap, swaps in an execution segment, and samples the badge's
 * painted `top` every frame: the pre-2026-11-30 linger made the badge dip 34px
 * (two rows stacked for 260ms) and float back. The contract is now |Δ| ≤ 3px
 * with no frame where the placeholder and the new segment coexist.
 *
 * Mounts the production ChatBody (no Electron, no LLM — window.electronAPI is a
 * callable/thenable hybrid stub), a fake live turn over one user message so the
 * empty-window placeholder row is part of the picture, and drives both edges
 * through window.__settle() / window.__park() / window.__output() to time them
 * against rAF sampling.
 *
 * Usage: node scripts/probe-turn-badge-fade.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-badge-fade-')), 'harness.js')

const HARNESS = `
import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { ChatBody } from './src/renderer/src/components/chat/ChatBody'

installThemeVars()
applyThemeAttr('light')

// Callable AND awaitable: hosts register electronAPI.onX(...) as an effect
// cleanup (must be a function) while other calls are awaited (must be
// thenable). One hybrid covers both without a per-method stub table.
const hybrid = new Proxy(function () {}, {
  get: (_t, prop) => {
    if (prop === 'then') return (res) => Promise.resolve([]).then(res)
    if (prop === 'catch' || prop === 'finally') return () => Promise.resolve([])
    return hybrid
  },
  apply: () => hybrid
})
window.electronAPI = new Proxy({}, { get: () => hybrid })

const USER = { id: 'u1', role: 'user', contentBlocks: [{ type: 'text', text: '你好' }], createdAt: '2026-11-28T00:00:00.000Z' }
const SEGMENTS = [{ type: 'single', msg: USER }]
// 首个输出：一个执行段（生产 ExecutionSegment 的几何 = 根 margin '8px 0' + 34px 行头）。
const EXEC_MSG = {
  id: 'a1',
  role: 'assistant',
  contentBlocks: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }],
  createdAt: '2026-11-28T00:00:01.000Z'
}
const OUTPUT = [...SEGMENTS, { type: 'execution', msgs: [EXEC_MSG] }]

function Harness() {
  const scrollRef = useRef(null)
  const shakeRef = useRef(null)
  const [ms, setMs] = useState(12000)
  const [status, setStatus] = useState('streaming')
  const [paused, setPaused] = useState(false)
  const [segments, setSegments] = useState(SEGMENTS)
  useEffect(() => {
    window.__live = (v) => setMs(v)
    window.__settle = () => setMs(null)
    // Manual stop: status parks on the user, the clock stays alive on purpose.
    window.__park = () => { setStatus('awaiting_continue'); setPaused(true) }
    window.__resume = () => { setStatus('streaming'); setPaused(false) }
    // First output: the transcript grows a segment — the placeholder's hand-off edge.
    window.__output = () => setSegments(OUTPUT)
    // Back to the send → first-token gap for the next arm.
    window.__reset = () => { setSegments(SEGMENTS); setMs(12000); setStatus('streaming'); setPaused(false) }
    window.__ready = true
  }, [])
  return (
    <div style={{ height: 460, width: 760, position: 'relative', background: '#fff', overflow: 'hidden' }}>
      <ChatBody
        welcome={false}
        isRequesting={ms != null}
        scrollRef={scrollRef}
        onScroll={() => {}}
        renderedSegments={segments}
        windowTop={0}
        turnPlacement={{ turnOf: {}, lastSegmentOfTurn: {} }}
        turnRows={[]}
        liveTurn={0}
        renderSegment={(seg) =>
          seg.type === 'execution' ? (
            <div
              data-probe-exec
              style={{ margin: '8px 0', height: 34, padding: '0 10px', border: '1px solid #e5e5e5', borderRadius: 8 }}
            >
              执行段
            </div>
          ) : (
            <div style={{ padding: '0 24px' }}>{seg.msg.contentBlocks[0].text}</div>
          )
        }
        agentStatus={{ status }}
        turnElapsedMs={ms}
        isError={false}
        isRetrying={false}
        retryCountdown={0}
        isAwaitingContinue={paused}
        isAwaitingExtension={false}
        onClearError={() => {}}
        conversationId="conv_probe"
        hasMessages
        navTopSlot={null}
        onSendMessage={() => {}}
        onCancel={() => {}}
        taskMode="default"
        newTaskProjectId={null}
        onTaskModeChange={() => {}}
        welcomeFocusToken="0"
        composerShakeRef={shakeRef}
        onSendBlocked={() => {}}
        hasApiKey
        approvalMode="outside-ask"
        onChangeApprovalMode={() => {}}
        onStopExecution={() => {}}
        onResumeExecution={() => {}}
      />
    </div>
  )
}

createRoot(document.getElementById('root')).render(
  <TranslationProvider>
    <Harness />
  </TranslationProvider>
)
`

await build({
  stdin: { contents: HARNESS, resolveDir: process.cwd(), loader: 'tsx', sourcefile: 'harness.tsx' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome114',
  outfile: OUT,
  tsconfig: 'tsconfig.web.json',
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  loader: { '.css': 'text', '.ttf': 'text', '.woff': 'text', '.woff2': 'text' },
  logLevel: 'warning',
  treeShaking: false,
})

const results = []
function check(name, pass, detail) {
  results.push({ name, pass })
  console.log(`${pass ? '  PASS' : '  FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const browser = await chromium.launch({ headless: !process.argv.includes('--headed') })
const page = await browser.newPage({ viewport: { width: 900, height: 700 } })
page.on('pageerror', (err) => console.log('  [page error]', err.message))
const PAGE = '<!doctype html><html><body style="margin:0;padding:20px"><div id="root"></div></body></html>'
await page.route('http://pm-probe.local/**', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }))
await page.goto('http://pm-probe.local/')
await page.addScriptTag({ path: OUT })
await page.waitForFunction('window.__ready === true')

const BADGE = '[data-pm-turn-status]'
const HOLD = '[data-pm-turn-placeholder]'
await page.waitForSelector(BADGE)

/** One read of everything the checks argue from. */
const read = () =>
  page.evaluate(
    ([badgeSel, holdSel]) => {
      const el = document.querySelector(badgeSel)
      const hold = document.querySelector(holdSel)
      const exec = document.querySelector('[data-probe-exec]')
      const reading = el?.querySelector('[data-pm-turn-elapsed]') ?? null
      return {
        present: !!el,
        opacity: el ? parseFloat(getComputedStyle(el).opacity) : null,
        transition: el ? getComputedStyle(el).transitionProperty + ' ' + getComputedStyle(el).transitionDuration : null,
        text: el ? el.textContent : null,
        // The block wraps BOTH rows; the frozen-reading claim is about the
        // badge row itself.
        reading: reading?.textContent ?? null,
        // Painted geometry (arm D): the badge row's top is the jitter metric.
        badgeTop: reading ? reading.getBoundingClientRect().top : null,
        placeholder: !!hold,
        holdOpacity: hold ? parseFloat(getComputedStyle(hold).opacity) : null,
        holdHeight: hold ? Math.round(hold.getBoundingClientRect().height) : null,
        holdTop: hold ? hold.getBoundingClientRect().top : null,
        holdTransition: hold ? getComputedStyle(hold).transitionProperty + ' ' + getComputedStyle(hold).transitionDuration : null,
        exec: !!exec,
        execTop: exec ? exec.getBoundingClientRect().top : null,
        // 「任务已暂停 / 继续执行 / 停止任务」 card. Checked by its own words so
        // it cannot be confused with the paused badge copy above it.
        stopPrompt: document.body.innerText.includes('继续执行'),
      }
    },
    [BADGE, HOLD],
  )

/**
 * rAF sampler: drive the edge inside the page (`settle` | `park` | `output`),
 * then record every painted frame until the duration runs out.
 */
const sample = (ms, driver) =>
  page.evaluate(
    async ([badgeSel, holdSel, dur, drv]) => {
      const out = []
      const t0 = performance.now()
      if (drv === 'park') window.__park()
      else if (drv === 'output') window.__output()
      else window.__settle()
      await new Promise((resolve) => {
        const tick = () => {
          const el = document.querySelector(badgeSel)
          const hold = document.querySelector(holdSel)
          const exec = document.querySelector('[data-probe-exec]')
          const reading = el?.querySelector('[data-pm-turn-elapsed]') ?? null
          out.push({
            t: Math.round(performance.now() - t0),
            present: !!el,
            opacity: el ? parseFloat(getComputedStyle(el).opacity) : null,
            text: el ? el.textContent : null,
            reading: reading?.textContent ?? null,
            badgeTop: reading ? reading.getBoundingClientRect().top : null,
            placeholder: !!hold,
            holdOpacity: hold ? parseFloat(getComputedStyle(hold).opacity) : null,
            holdHeight: hold ? Math.round(hold.getBoundingClientRect().height) : null,
            exec: !!exec,
            execTop: exec ? exec.getBoundingClientRect().top : null,
          })
          if (performance.now() - t0 < dur) requestAnimationFrame(tick)
          else resolve()
        }
        requestAnimationFrame(tick)
      })
      return out
    },
    [BADGE, HOLD, ms, driver],
  )

console.log('── baseline: a live turn over one user message ──')
const base = await read()
check('baseline: badge block mounted', base.present === true)
check('baseline: fully opaque (no leftover fade)', base.opacity === 1, String(base.opacity))
check('baseline: reading is the live clock (12s)', /12/.test(base.reading ?? ''), base.reading)
check('baseline: copy is the running wording', /执行中/.test(base.text ?? '') && !/已暂停/.test(base.text ?? ''), base.text)
check('baseline: opacity has a 260ms transition', /opacity/.test(base.transition ?? '') && /0\.26s|260ms/.test(base.transition ?? ''), base.transition)
check('baseline: empty-window placeholder is above the badge (live, no output yet)', base.placeholder === true)
check(
  'baseline: placeholder is the full 34px row at full opacity',
  base.holdHeight === 34 && base.holdOpacity === 1,
  `h=${base.holdHeight} o=${base.holdOpacity}`,
)
check(
  'baseline: placeholder carries the collapse transition (opacity + height)',
  /opacity/.test(base.holdTransition ?? '') && /height/.test(base.holdTransition ?? '') && /0\.26s|260ms/.test(base.holdTransition ?? ''),
  base.holdTransition,
)
check('baseline: no stop prompt while the turn is running', base.stopPrompt === false)

console.log('── arm A: settle then revive inside the linger window ──')
await page.evaluate(() => window.__settle())
await page.waitForTimeout(100)
const mid = await read()
check('A: mid-linger the block is still painted, partially transparent', mid.present === true && mid.opacity > 0 && mid.opacity < 1, `opacity=${mid.opacity}`)
check('A: the placeholder is fading too (both rows come from the same prop)', mid.placeholder === true && mid.holdOpacity < 1, `hold=${mid.holdOpacity}`)
await page.evaluate(() => window.__live(13000))
await page.waitForTimeout(450)
const revived = await read()
check(
  'A: reviving cancels the timer — block never unmounted and is opaque again',
  revived.present === true && revived.opacity === 1,
  `present=${revived.present} opacity=${revived.opacity}`,
)
check('A: revived reading follows the new tick (13s)', /13/.test(revived.reading ?? ''), revived.reading)
check(
  'A: revived placeholder is back to a full 34px row',
  revived.placeholder === true && revived.holdHeight === 34 && revived.holdOpacity === 1,
  `h=${revived.holdHeight} o=${revived.holdOpacity}`,
)

console.log('── arm C: manual stop parks the turn (2026-11-28 五刀) ──')
const prePark = revived
const parkedFrames = await sample(700, 'park')
const parkedPainted = parkedFrames.filter((f) => f.present)
const holdPainted = parkedFrames.filter((f) => f.placeholder)
const holdFading = holdPainted.filter((f) => f.holdOpacity > 0 && f.holdOpacity < 1)
const holdGone = parkedFrames.find((f) => !f.placeholder)
const lastHold = holdPainted[holdPainted.length - 1]

check(
  'C: badge never fades — the turn parked, it did not settle',
  parkedPainted.every((f) => f.opacity === 1),
  `${parkedPainted.length} frames at opacity ${parkedPainted[0]?.opacity}`,
)
check('C: the placeholder fades out in painted frames (linger, not a hard cut)', holdFading.length >= 3, `${holdFading.length} fractional frames`)
check(
  'C: the placeholder height collapses to 0 along with the fade',
  lastHold !== undefined && lastHold.holdHeight === 0,
  `last painted height=${lastHold?.holdHeight}ms`,
)
check('C: the placeholder is unmounted after the linger window', holdGone !== undefined && holdGone.t >= 200, `gone t=${holdGone?.t}ms`)
check(
  'C: the badge copy switches to the paused wording',
  /已暂停/.test(parkedPainted[parkedPainted.length - 1]?.text ?? ''),
  parkedPainted[parkedPainted.length - 1]?.text,
)
// Wording flips to 已暂停/执行中 on the same frame; the CLOCK is what must not move.
const clock = (s) => (s ?? '').match(/\d+/g)?.join(':') ?? ''
check(
  'C: the reading is frozen at the parked value (no extrapolation while parked)',
  parkedPainted.every((f) => clock(f.reading) === clock(prePark.reading)) && /13/.test(clock(prePark.reading)),
  `before=${prePark.reading} frames=${parkedPainted[0]?.reading}`,
)
const parked = await read()
check('C: the stop prompt card is on screen', parked.stopPrompt === true)
check('C: nothing is left of the placeholder', parked.placeholder === false)

console.log('── arm B: final settle from the parked state — the fade a user actually sees ──')
const pre = await read()
const frames = await sample(700, 'settle')
const painted = frames.filter((f) => f.present)
const fading = painted.filter((f) => f.opacity > 0 && f.opacity < 1)
const lastPresent = painted[painted.length - 1]
const firstGone = frames.find((f) => !f.present)

check('B: the node stays in the DOM while it fades (linger, not a hard cut)', fading.length >= 3, `${fading.length} fractional frames`)
check(
  'B: opacity decreases monotonically (no bounce)',
  fading.every((f, i) => i === 0 || f.opacity <= fading[i - 1].opacity + 0.001),
  fading
    .slice(0, 6)
    .map((f) => f.opacity.toFixed(2))
    .join(' → '),
)
check(
  'B: the reading is FROZEN at the last value during the fade (paused wording kept)',
  fading.every((f) => f.reading === pre.reading) && /13/.test(pre.reading ?? '') && /已暂停/.test(pre.text ?? ''),
  `settle=${pre.reading} vs first fade frame=${fading[0]?.reading}`,
)
check(
  'B: the placeholder stays gone (it left when the turn was parked)',
  frames.every((f) => f.placeholder === false),
)
check('B: unmount lands after the linger window, not in the settle commit', firstGone !== undefined && firstGone.t >= 200, `firstGone t=${firstGone?.t}ms`)
check('B: nothing left behind', frames[frames.length - 1].present === false)
check('B: no fading frame outlives the unmount (opacity 0 frame is allowed)', lastPresent === undefined || lastPresent.present === true)

console.log('── arm D: first output arrives — the row is REPLACED, not faded (2026-11-30) ──')
await page.evaluate(() => window.__reset())
await page.waitForFunction(() => {
  const h = document.querySelector('[data-pm-turn-placeholder]')
  return !!h && Math.round(h.getBoundingClientRect().height) === 34
})
const preOut = await read()
const outFrames = await sample(420, 'output')
const afterOut = await read()
const badgeFrames = outFrames.filter((f) => f.badgeTop != null)
const holdFrames = outFrames.filter((f) => f.placeholder)
const sharedFrames = outFrames.filter((f) => f.exec && f.placeholder)
const firstExec = outFrames.find((f) => f.exec)
const shift = (f) => Math.abs(f.badgeTop - preOut.badgeTop)

check('D: the placeholder was up before the swap (34px, live gap)', preOut.placeholder === true && preOut.holdHeight === 34, `h=${preOut.holdHeight}`)
check('D: the new segment lands', afterOut.exec === true && firstExec !== undefined, `first exec t=${firstExec?.t}ms`)
check('D: the new row and the placeholder never share a frame (no double occupancy)', sharedFrames.length === 0, `${sharedFrames.length} shared frames`)
check(
  'D: the placeholder is unpainted in the very frame the segment appears',
  firstExec !== undefined && firstExec.placeholder === false,
  `first exec frame: placeholder=${firstExec?.placeholder}`,
)
check(
  'D: the placeholder never passes through an intermediate height',
  holdFrames.every((f) => f.holdHeight === 34),
  `${holdFrames.length} placeholder frames: ${[...new Set(holdFrames.map((f) => f.holdHeight))].join(',')}`,
)
check(
  'D: the badge does not dip — |top − before| stays within 3px for every frame',
  badgeFrames.length > 0 && Math.max(...badgeFrames.map(shift)) <= 3,
  `max |Δ|=${Math.max(...badgeFrames.map(shift)).toFixed(1)}px (before=${preOut.badgeTop?.toFixed(1)})`,
)
check(
  'D: the new row lands where the placeholder was (margins collapse; ≤8px)',
  afterOut.execTop != null && preOut.holdTop != null && Math.abs(afterOut.execTop - preOut.holdTop) <= 8,
  `execTop=${afterOut.execTop?.toFixed(1)} vs placeholder ${preOut.holdTop?.toFixed(1)}`,
)
check('D: the reading keeps running (the turn did not park)', /12/.test(afterOut.reading ?? '') && !/已暂停/.test(afterOut.text ?? ''), afterOut.text)

await browser.close()

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
