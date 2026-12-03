/**
 * Segment commit-flash probe (real Chromium).
 *
 * The report (2026-12-01): a transcript of [▸thinking] [narration] [▸tools]
 * blinks its FIRST row when the tool row lands — 「segment1 》message 》segment2
 * 结构时，当 segment2 出现时，segment1 也会同步闪烁一次」.
 *
 * Mechanism: every streaming execution slice is a synthetic segment
 * (`e-streaming-think` / `e-streaming-exec`). At commit the same content lands
 * as `__think` / `__exec` slices of the message, and the key used to be derived
 * from the message id — a key change unmounts the group and replays
 * SegmentBlock's entrance animation over content the user was already reading.
 * The text tail had already solved this (LiveKeys, 2026-11-13); the execution
 * slices now mint their own keys and the settled slice adopts them.
 *
 * A source scan can only see the keys match. This probe mounts the production
 * ChatBody + the production buildSegments, drives think → text → tool → commit,
 * and compares the PAINTED nodes: same element instance = no remount = no
 * entrance replay. It also counts mounts per key, so a double mount (live row +
 * settled row) would be caught even if the keys happened to match.
 *
 * Usage: node scripts/probe-segment-commit-flash.mjs [--headed]
 */
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OUT = join(mkdtempSync(join(tmpdir(), 'pm-seg-commit-')), 'harness.js')

const HARNESS = `
import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TranslationProvider } from './src/renderer/src/i18n/useTranslation'
import { installThemeVars, applyThemeAttr } from './src/renderer/src/theme/dom'
import { ChatBody } from './src/renderer/src/components/chat/ChatBody'
import { buildSegments, createLiveKeys, getSegmentKey } from './src/renderer/src/components/chat/message-segments'

installThemeVars()
applyThemeAttr('light')

const hybrid = new Proxy(function () {}, {
  get: (_t, prop) => {
    if (prop === 'then') return (res) => Promise.resolve([]).then(res)
    if (prop === 'catch' || prop === 'finally') return () => Promise.resolve([])
    return hybrid
  },
  apply: () => hybrid
})
window.electronAPI = new Proxy({}, { get: () => hybrid })

const textBlock = (text) => ({ type: 'text', text })
const thinkBlock = (text) => ({ type: 'thinking', thinking: text })
const toolBlock = (id) => ({ type: 'tool_use', id, name: 'read', input: {}, status: 'pending' })
const msg = (id, role, blocks) => ({ role, id, createdAt: '2026-12-01T00:00:00.000Z', contentBlocks: blocks })

const USER = msg('u1', 'user', [textBlock('你好')])

// Child effects run before the parent's, so the accounting maps must exist at
// module scope — initialising them in Harness's effect crashes the first mount.
window.__mounts = {}
window.__unmounts = {}

// Per-key mount accounting: a remount (new node for the same key) or a second
// key for the same row both show up here.
function ProbeRow({ segKey, label }) {
  useEffect(() => {
    window.__mounts[segKey] = (window.__mounts[segKey] || 0) + 1
    return () => {
      window.__unmounts[segKey] = (window.__unmounts[segKey] || 0) + 1
    }
  }, [segKey])
  return (
    <div
      data-probe-row
      data-seg-key={segKey}
      style={{ height: 34, margin: '0 24px', border: '1px solid #eee', borderRadius: 6, display: 'flex', alignItems: 'center' }}
    >
      {label}
    </div>
  )
}

function Harness() {
  const scrollRef = useRef(null)
  const shakeRef = useRef(null)
  const liveKeysRef = useRef(createLiveKeys())
  const cachedRef = useRef([])
  const accumRef = useRef(new Map())
  const [messages, setMessages] = useState([USER])
  const [blocks, setBlocks] = useState([])
  const [streaming, setStreaming] = useState(true)

  const segments = useMemo(() => {
    cachedRef.current = buildSegments({
      messages,
      isStreaming: streaming,
      streamingBlocks: blocks,
      cached: cachedRef.current,
      streamingToolAccum: accumRef.current,
      liveKeys: liveKeysRef.current,
    })
    return cachedRef.current
  }, [messages, blocks, streaming])

  useEffect(() => {
    window.__think = () => setBlocks([thinkBlock('推理')])
    window.__text = () => setBlocks([thinkBlock('推理'), textBlock('叙述')])
    window.__tool = () => setBlocks([thinkBlock('推理'), textBlock('叙述'), toolBlock('t1')])
    window.__commit = () => {
      setMessages([USER, msg('m2', 'assistant', [thinkBlock('推理'), textBlock('叙述'), toolBlock('t1')])])
      setBlocks([])
    }
    // Element identities of the current rows, kept OUTSIDE the DOM.
    window.__grab = () => {
      window.__nodes = Array.from(document.querySelectorAll('[data-probe-row]'))
      return window.__nodes.map((el) => el.getAttribute('data-seg-key'))
    }
    window.__compare = () => {
      const now = Array.from(document.querySelectorAll('[data-probe-row]'))
      return now.map((el, i) => ({
        key: el.getAttribute('data-seg-key'),
        sameNode: window.__nodes[i] === el,
      }))
    }
    window.__ready = true
  }, [])

  return (
    <div style={{ height: 460, width: 760, position: 'relative', background: '#fff', overflow: 'hidden' }}>
      <ChatBody
        welcome={false}
        isRequesting={streaming}
        scrollRef={scrollRef}
        onScroll={() => {}}
        renderedSegments={segments}
        windowTop={0}
        turnPlacement={{ turnOf: {}, lastSegmentOfTurn: {} }}
        turnRows={[]}
        liveTurn={0}
        renderSegment={(seg) => (
          <ProbeRow segKey={getSegmentKey(seg)} label={seg.type === 'execution' ? 'exec' : seg.msg.id} />
        )}
        agentStatus={{ status: 'streaming' }}
        turnElapsedMs={null}
        isError={false}
        isRetrying={false}
        retryCountdown={0}
        isAwaitingContinue={false}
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

const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

console.log('── streaming: [user] [▸thinking] [narration] [▸tools] ──')
await page.evaluate(() => window.__think())
await settle()
await page.evaluate(() => window.__text())
await settle()
await page.evaluate(() => window.__tool())
await settle()

const liveKeys = await page.evaluate(() => window.__grab())
check('the streaming row structure is user → think → text → tools', liveKeys.length === 4, liveKeys.join(' | '))
check(
  'the execution rows carry minted live keys (not synthetic ids)',
  liveKeys[1].startsWith('live-think-') && liveKeys[3].startsWith('live-exec-'),
  `${liveKeys[1]} / ${liveKeys[3]}`,
)
check('think and tools hold different keys', liveKeys[1] !== liveKeys[3], `${liveKeys[1]} vs ${liveKeys[3]}`)

console.log('── commit: the same content lands as __think / __text / __exec ──')
await page.evaluate(() => window.__commit())
await settle()

const after = await page.evaluate(() => window.__compare())
const mountsAfter = await page.evaluate(() => ({ ...window.__mounts }))
const unmounts = await page.evaluate(() => ({ ...window.__unmounts }))

check('the row structure is unchanged by the commit', after.length === 4, after.map((r) => r.key).join(' | '))
check(
  'every row is the SAME painted node (no remount anywhere)',
  after.every((r) => r.sameNode),
  after.map((r) => R2(r)).join(' '),
)
check(
  'the execution rows keep the exact keys the stream showed',
  after[1].key === liveKeys[1] && after[3].key === liveKeys[3],
  `${after[1].key} / ${after[3].key}`,
)
check('no row was unmounted during the commit (no entrance replay)', Object.keys(unmounts).length === 0, Object.keys(unmounts).join(',') || 'none')
check(
  'every key mounted exactly once for the whole run',
  Object.values(mountsAfter).every((n) => n === 1) && Object.keys(mountsAfter).length === 4,
  Object.entries(mountsAfter)
    .map(([k, n]) => `${k}×${n}`)
    .join(' '),
)
check(
  'the commit did not mint any extra key (no __think/__exec / e- ids in the DOM)',
  after.every((r) => !/__think|__text|__exec/.test(r.key) && !r.key.startsWith('e-')),
  after.map((r) => r.key).join(' | '),
)

// R2 is just a compact "✓/✗" for the sameNode list in the detail column.
function R2(r) {
  return `${r.key}:${r.sameNode ? 'same' : 'NEW'}`
}

await browser.close()

const failed = results.filter((r) => !r.pass)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
process.exit(failed.length === 0 ? 0 : 1)
