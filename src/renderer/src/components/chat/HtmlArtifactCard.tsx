/**
 * The HTML artifact card (2026-09-23): a ```html fence in an assistant message
 * renders here instead of the code highlighter — the Doubao-pattern visual aid
 * (model emits a self-contained static HTML fragment; the chat shows it as an
 * inline sandboxed preview card with the source one tab away). The dispatch
 * lives in CodeBlock (`isHtmlFenceLang`), which every XMarkdown site in the
 * chat shares, so streaming, settled history and the TranscriptView reuses
 * (experts, tool studio, run records) all get the card without per-view wiring.
 *
 * Isolation is the security model: the `sandbox` carries no same-origin flag,
 * so the fragment gets an opaque origin — no localStorage, no cookies, no
 * access to `window.electronAPI` or the app DOM. Scripts and forms still run
 * (the cards are meant to be interactive). The frame is served a
 * `local-file:` URL over a tmp copy (review 2026-09-25 P1), not srcdoc: the
 * page's `script-src` lost 'unsafe-inline', and a srcdoc document INHERITS
 * the parent CSP, which would kill the model's inline JS. blob: was the first
 * migration and is wrong — measured in `scripts/probe-csp-inheritance.mjs`,
 * a blob: child FIRES its load event and still refuses its inline script
 * (the creator's policy applies), so the blob path died exactly where srcdoc
 * would have. `local-file:` is the app's own protocol (protocol.handle in
 * main, the preview pane's) and does NOT inherit — same probe, same sandbox
 * flags. The copy is content-addressed (hashText), so an unchanged document
 * maps to the same path and a re-render never reloads the frame; tmp-cleanup
 * sweeps the directory (7 days — the copy is re-written on the next mount
 * anyway). SSR/jsdom have no `electronAPI` write, so they render the srcdoc
 * fallback below and the effect never replaces it. `allow-popups` without
 * `-to-escape` stays deliberately: it is the only path an in-card
 * `target=_blank` link has to the window open handler → scheme-gated
 * `shell.openExternal` in main, and popped frames remain sandboxed because
 * `-to-escape` is absent.
 *
 * Streaming (2027-01-02 user ruling): while the fence is unterminated the card
 * shows ONLY a "生成中…" placeholder — no partial HTML, no iframe, no source
 * code — and renders the full document once `streaming` flips false. The old
 * live-preview path reloaded a half-written frame every second and could flash
 * raw/broken markup; the placeholder keeps the transcript calm.
 *
 * Height: EVERY card reports its document's CONTENT height via postMessage
 * (load + resize + ResizeObserver) and the card grows to that full height,
 * floored at CARD_MIN_HEIGHT. No upper cap (2027-01-02: a capped card showed
 * an inner scrollbar — 800px cap cut the Muse research card short); the chat
 * transcript scroller handles long cards instead of a nested scrollbar.
 * The reporter measures the root element's rect (+ body scroll extent), NOT
 * documentElement.scrollHeight — that value is floored by the iframe's current
 * viewport height, so short fragments stuck at the default 280px and a grown
 * card could never shrink back (see shared/preview/html-inject.ts).
 * Fragments carry the measure script in their generated shell; a full
 * document (the model emitted `<!doctype html>`/`<html>`) keeps its markup
 * and gets the script injected before `</body>`. Full documents used to pass
 * through verbatim and rode the default height clipped — models emit full
 * documents for simple cards constantly, so the card showed 280px of a much
 * taller page (user report 2026-10-08: 高度展示不完整).
 *
 * Width (2026-12-27, the same report): the frame also reports its INK width —
 * text rects plus boxes that actually paint, because a bare <p>/<div> spans
 * the viewport invisibly — and the card HUGS it instead of filling the
 * transcript column (user report: 内容没这么宽，外层组件却撑满转写区). Ink at
 * or over the viewport is full-bleed/overflow, NOT a hug: the card stays
 * width:100% (max-width clamps overflow display) and keeps tracking the
 * column on resize. Genuine hugs clamp to [CARD_MIN_WIDTH, the column] and
 * shrink through WIDTH_SHRINK_HYSTERESIS_PX + a rendered-width staleness gate
 * (WIDTH_STALE_VW_SLACK_PX) — the width loop is self-referential (the frame
 * measures at whatever width the card applied), so damping and staleness
 * checks are what stand between a hug and a runaway/freeze; both were
 * reproduced in real Chromium before the guards.
 *
 * Both shapes get their meta CSP stripped on the served copy: local-file has
 * no response headers, so meta is the only CSP vector, and a strict one would
 * kill the model's own inline scripts AND the measure script — height back to
 * the default, clipped (the preview pane strips for the same reason).
 *
 * Chrome (2026-10-09 user ruling): the header bar is hover chrome, not
 * content — at rest the card is a bare rounded iframe with NO border (the
 * border never appears, hovered or not); hovering floats the five controls
 * (preview/code tabs + copy/browser/pane) in a toolbar OUTSIDE the card's
 * top-right corner, and a streaming badge rides the top-left. When a clipping
 * ancestor's top edge leaves no headroom (the transcript scroller — the card
 * the user just scrolled into the upper viewport), the chrome flips to the
 * card's INSIDE top corners (`.pm-html-card-flip`), or the scroller cuts it
 * off. Inline styles cannot express hover state, so the chrome rides one
 * injected sheet (`.pm-html-card-*`, the CommandCard pulseKeyframe
 * precedent); the root's overflow:clip lives on `.pm-html-card-body`
 * instead, or it would clip the outside toolbar.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button, Tooltip } from 'antd'
import { ChromeOutlined, CopyOutlined, ExpandOutlined, FileImageOutlined, LoadingOutlined } from '@ant-design/icons'
import { useTranslation } from '../../i18n/useTranslation'
import { openInPreviewPane } from '../../stores/previewPaneStore'
import { buildCardDocument, HTML_ARTIFACT_SANDBOX } from '../../../../shared/preview/html-inject'
import { localFileUrl } from '../../../../shared/preview/local-file-url'
import { notify, reportSilentFailure } from '../../utils/notify'

// buildCardDocument (with the measure script and the full-document test) moved
// to shared/preview/html-inject — the extension panel's card builds the same
// frame document, and the panel may not import this file (it would drag antd
// into the content-script bundle). Re-exported here for the existing tests.
export { buildCardDocument }

const CARD_MIN_HEIGHT = 48
const CARD_DEFAULT_HEIGHT = 280
/** The source-code tab keeps its own scroll viewport (a 32KB card is tall);
 *  only the rendered preview grows without an upper cap. */
const CODE_VIEW_MAX_HEIGHT = 800
/** The width-hug floor: a fragment that paints almost nothing ("hi" in a
 *  bold tag measures ~20px) must not collapse into an unreadable sliver, and
 *  an empty/before-paint report of 0 needs a resting width. */
const CARD_MIN_WIDTH = 120
/** Shrink damping for the width hug. The frame's report at viewport V can
 *  legitimately read a little under the card's current width — V-2 (the
 *  root's 1px transparent border on both sides) or V-15 (a transient frame
 *  scrollbar eating layout width) — and applying those verbatim feeds a
 *  runaway: report < width → narrower viewport → report < width again,
 *  walking the card down to the minimum one resize tick at a time. So a
 *  shrink only applies when it clears this margin; genuine hugs (800→300)
 *  clear it at once, sub-margin drift stays. Growth is un-damped: on the
 *  other axis report > viewport only happens for genuinely overflowing
 *  content, exactly the signal to widen. */
const WIDTH_SHRINK_HYSTERESIS_PX = 24
/** Shrink reports measured at a viewport far from the card's RENDERED width
 *  are stale — the width measurement depends on the width the card applies,
 *  so such a report describes a layout the card already moved off (a leftover
 *  from before an application took effect; the pre-layout floor clamp used to
 *  trap full-bleed cards this way). Adopting it would re-cramp the frame and
 *  freeze the hug at the cramped width — every later report then measures the
 *  cramped layout and agrees with it. Within the slack, a vw off the rendered
 *  width is just the frame's scrollbar (~15px) — those reports still vote
 *  (and the hysteresis above damps their dip). */
const WIDTH_STALE_VW_SLACK_PX = 40
/** How long the toolbar survives the pointer fully leaving the card — the
 *  dropdown exit-intent grace that makes the outside toolbar reachable by a
 *  fast flick (see CARD_CHROME_CSS). */
const CHROME_LEAVE_GRACE_MS = 150
/** Headroom (px) the outside toolbar needs above the card; when the card sits
 *  closer to a clipping ancestor's top (the transcript scroller — the user
 *  just scrolled the card into the upper viewport), the chrome flips to the
 *  card's INSIDE top corners instead, or the scroller cuts it off — reported
 *  as 「被前一个消息块遮挡」. */
const CHROME_FLIP_HEADROOM_PX = 48

/** useLayoutEffect in the browser (swap the blob URL in before paint), the
 *  plain effect under SSR/node — a server render of a layout effect warns and
 *  runs nothing anyway. The card is browser-only; the alias exists for the
 *  renderToStaticMarkup test that mounts it. */
const useFrameLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

/** Whether frames here can be served from disk: the renderer preload exposes
 *  `writeFile`, SSR/jsdom do not. Evaluated at module load — the bridge
 *  exists before page scripts — and it is what splits a local-file frame
 *  (browser) from the srcdoc fallback (everything else). */
const CAN_PERSIST = typeof window !== 'undefined' && typeof window.electronAPI?.writeFile === 'function'

/** The fence's language field selects the card: `html`, case-insensitive, and
 *  an info string's leading word (`html hl_lines` etc.) — mirroring how
 *  resolveCodeLang ignores fence parameters. */
export function isHtmlFenceLang(lang: string | undefined): boolean {
  return lang?.trim().toLowerCase().split(/\s+/)[0] === 'html'
}

/** FNV-1a + length suffix: a stable, collision-unlikely-enough file stem so
 *  re-opening the same card reuses its tmp copy instead of accumulating. */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${(h >>> 0).toString(16)}-${text.length.toString(16)}`
}

/** Write `content` to the content-addressed tmp html-cards dir and return the
 *  absolute path; null when the write (or dataPaths) fails — the frame treats
 *  that as "fall back to srcdoc". The frame AND the header actions all pass
 *  the built document (`doc`): the Web Components runtime + CSP shell must
 *  travel with the file for 在浏览器打开 / 在预览中打开 / 导出图片 to look
 *  like the card (raw fence code rendered unstyled pm-* tags). */
export async function persistHtmlCopy(content: string): Promise<string | null> {
  try {
    const paths = await window.electronAPI.getDataPaths()
    // Renderer-layer writes carry no session context, so the guard applies
    // only the baseline deny roots — the app's own data dir stays writable.
    const filePath = `${paths.dataDir}/tmp/html-cards/${hashText(content)}.html`
    const res = await window.electronAPI.writeFile({ filePath, content })
    return res.success ? filePath : null
  } catch {
    return null
  }
}

/** Absolute fs path → the local-file: URL. Windows drive letters ride the
 *  URL hostname (local-file://C:/…), which serveLocalFile's
 *  resolveLocalFilePath reads back — same conversion LocalImage uses. */
export function toLocalFileUrl(filePath: string): string {
  return localFileUrl(filePath)
}

/** The card's rest/hover chrome (see the header comment). Hover state is JS,
 *  not `:hover`: a pure CSS gate flips `pointer-events` in the SAME frame the
 *  card loses hover, so one mouse event that jumps past the toolbar's hit box
 *  (a fast flick covers 30px+) leaves the pointer parked on a pass-through
 *  toolbar that can never re-hover — a deadlock the probe reproduced. The
 *  `.pm-html-card-on` class is applied by the component with a 150ms
 *  leave-grace (the dropdown exit-intent pattern): the toolbar stays
 *  interactive through the gap, and re-entering cancels the hide. No hover
 *  border (2026-10-09 ruling): the root keeps a constant 1px transparent
 *  border so the card's box never shifts. `.pm-html-card-float` sits at
 *  `bottom: 100%` — entirely above the card, never clipped by it. */
const CARD_CHROME_CSS = `
.pm-html-card-body { overflow: hidden; }
.pm-html-card-streaming { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border: 1px solid var(--pm-border-soft); background: var(--pm-tile-bg, var(--pm-code-bg)); color: var(--pm-text-muted); font-size: 12px; line-height: 1.5; user-select: none; }
.pm-html-card-float { position: absolute; bottom: 100%; right: 0; padding-bottom: 6px; opacity: 0; pointer-events: none; transition: opacity 0.15s ease; z-index: 30; }
.pm-html-card-on .pm-html-card-float { opacity: 1; pointer-events: auto; }
.pm-html-card-toolbar { display: flex; align-items: center; gap: 4px; padding: 2px 6px; background: var(--pm-tile-bg, var(--pm-code-bg)); border: 1px solid var(--pm-border-soft); border-radius: 8px; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.14); }
.pm-html-card-stream { position: absolute; bottom: 100%; left: 0; padding-bottom: 6px; pointer-events: none; z-index: 30; }
.pm-html-card-flip .pm-html-card-float { bottom: auto; top: 6px; }
.pm-html-card-flip .pm-html-card-stream { bottom: auto; top: 6px; }
`
let cardChromeInjected = false
if (typeof document !== 'undefined' && !cardChromeInjected) {
  const el = document.createElement('style')
  el.textContent = CARD_CHROME_CSS
  document.head.appendChild(el)
  cardChromeInjected = true
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }): React.ReactElement {
  return (
    <button
      onClick={onClick}
      style={{
        border: 'none',
        cursor: 'pointer',
        padding: '3px 8px',
        borderRadius: 6,
        fontSize: 12,
        lineHeight: '16px',
        color: active ? 'var(--pm-text-strong)' : 'var(--pm-text-muted)',
        background: active ? 'var(--pm-hover-weak)' : 'transparent',
        fontFamily: 'inherit',
      }}
    >
      {children}
    </button>
  )
}

/** Save-As default name for the JPEG export — the same stamp shape
 *  ImageViewer uses for its screenshots (date + time, sortable). */
function exportDefaultName(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `pulsemind-html-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.jpg`
}

/** Host-side validation for the frame's `pm-open-file` message: path must be
 *  a non-empty string (≤1000 chars), line an optional positive integer. The
 *  message comes from the sandboxed frame, so everything is re-checked here —
 *  a hostile fragment can at most ask to open a file in the preview pane. */
export function parseOpenFileMessage(data: unknown): { path: string; line?: number } | null {
  if (!data || typeof data !== 'object') return null
  const rec = data as { path?: unknown; line?: unknown }
  if (typeof rec.path !== 'string') return null
  const path = rec.path.trim()
  if (!path || path.length > 1000) return null
  let line: number | undefined
  if (typeof rec.line === 'number' && Number.isFinite(rec.line) && rec.line > 0) line = Math.floor(rec.line)
  else if (typeof rec.line === 'string' && /^\d+$/.test(rec.line.trim())) line = Number(rec.line.trim())
  return line !== undefined && line > 0 ? { path, line } : { path }
}

export function HtmlArtifactCard({ code, streaming }: { code: string; streaming: boolean }): React.ReactElement {
  const { t, locale } = useTranslation()
  const [view, setView] = useState<'preview' | 'code'>('preview')
  const [bodyHeight, setBodyHeight] = useState<number | null>(null)
  const [bodyWidth, setBodyWidth] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Hover chrome with a leave-grace (CARD_CHROME_CSS has the why). mouseenter
  // /mouseleave don't fire when the pointer moves between descendants, so
  // crossing from the iframe into the toolbar never toggles; only fully
  // exiting the card starts the grace, and re-entering cancels it.
  const [chromeOn, setChromeOn] = useState(false)
  const [chromeFlipped, setChromeFlipped] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const chromeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollFlipRafRef = useRef<number | null>(null)
  /** Per-hover room check: the outside toolbar needs CHROME_FLIP_HEADROOM_PX
   *  above the card, and every clipping/scrolling ancestor's top edge (the
   *  transcript scroller) cuts what crosses it — inside corners when tight.
   *  Also the LIVE re-measure while the chrome is up: scrolling under a
   *  stationary pointer (the wheel over the card fires no mouseenter) drifts
   *  the card toward the scroller's top edge and strands a hover-time
   *  decision — the stale outside toolbar gets clipped, the exact occlusion
   *  the flip exists to avoid. Same-value setState bails, so settled wheel
   *  ticks cost no re-render. */
  const measureChromeFlip = useCallback(() => {
    const root = rootRef.current
    if (!root) return
    let limit = 0
    let node: HTMLElement | null = root.parentElement
    while (node) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(node).overflowY)) {
        limit = Math.max(limit, node.getBoundingClientRect().top + node.clientTop)
      }
      node = node.parentElement
    }
    setChromeFlipped(root.getBoundingClientRect().top - limit < CHROME_FLIP_HEADROOM_PX)
  }, [])
  const chromeEnter = useCallback(() => {
    if (chromeTimerRef.current) clearTimeout(chromeTimerRef.current)
    chromeTimerRef.current = null
    measureChromeFlip()
    setChromeOn(true)
  }, [measureChromeFlip])
  const chromeLeave = useCallback(() => {
    if (chromeTimerRef.current) clearTimeout(chromeTimerRef.current)
    chromeTimerRef.current = setTimeout(() => setChromeOn(false), CHROME_LEAVE_GRACE_MS)
  }, [])
  // Capture-phase scroll: scroll events don't bubble, and the scroller is an
  // ancestor of the card. Two costs are bounded here (full_20261011 M1-P1-1):
  // (1) TARGET GATE — the capture listener sees EVERY scroller's events
  // (sidebar, workbench, plan panel); only ones from the card's own ancestor
  // chain can change the flip verdict, the rest early-return without touching
  // layout. (2) rAF COALESCING — streaming auto-scroll fires per frame; one
  // measure per frame instead of one per event.
  useEffect(() => {
    if (!chromeOn) return
    const onScroll = (e: Event) => {
      const t = e.target
      if (!(t instanceof Node)) return
      const root = rootRef.current
      // The scroll TARGET is the scroller itself — an ancestor of the card.
      // The old gate tested the reverse direction (root ⊇ target, i.e. only
      // descendants) and nothing in the card's subtree scrolls the parent
      // document (iframe scrolls don't cross documents) — it admitted ≈ the
      // empty set and silently disabled the live re-measure
      // (review_20261011 中5). Pass root or any ancestor.
      if (!root || !(t === root || t.contains(root))) return
      if (scrollFlipRafRef.current !== null) return
      scrollFlipRafRef.current = requestAnimationFrame(() => {
        scrollFlipRafRef.current = null
        measureChromeFlip()
      })
    }
    // The listener rides the card's OWN ROOT NODE (document here, the panel's
    // ShadowRoot in the extension mirror): scroll events are non-composed and
    // never cross a shadow boundary, so a window capture listener never sees
    // the panel transcript's scroller — measured, only a ShadowRoot-capture
    // listener receives it. Same code both sides keeps the mirror honest.
    const rootNode = rootRef.current?.getRootNode()
    if (!rootNode) return
    rootNode.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', measureChromeFlip)
    return () => {
      if (scrollFlipRafRef.current !== null) cancelAnimationFrame(scrollFlipRafRef.current)
      scrollFlipRafRef.current = null
      rootNode.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', measureChromeFlip)
    }
  }, [chromeOn, measureChromeFlip])
  useEffect(
    () => () => {
      if (chromeTimerRef.current) clearTimeout(chromeTimerRef.current)
    },
    [],
  )

  // No live preview while streaming: the full text renders once, when the
  // fence closes (2027-01-02 user ruling — placeholder instead of partial code).
  const doc = useMemo(() => buildCardDocument(code, { locale: locale === 'en' ? 'en' : 'zh' }), [code, locale])

  // Serve the frame from a local-file: URL over a tmp copy (header comment:
  // srcdoc — and blob:, measured — inherit the renderer CSP and kill the
  // model's inline JS). A layout effect so the first URL lands before paint
  // wherever the async write allows; until it does, the frame carries neither
  // src nor srcDoc (about:blank — better than a srcdoc frame that loads with
  // its scripts refused and then reloads). Stale resolutions are dropped by
  // the cleanup flag; the file itself is content-addressed and swept by
  // tmp-cleanup, so there is no URL lifetime to manage here.
  const [frameUrl, setFrameUrl] = useState<string | null>(null)
  const [persistFailed, setPersistFailed] = useState(false)
  useFrameLayoutEffect(() => {
    if (!CAN_PERSIST || streaming) return // no write path: the srcdoc fallback is the render
    let stale = false
    void persistHtmlCopy(doc).then((filePath) => {
      if (stale) return
      if (filePath) {
        setPersistFailed(false)
        setFrameUrl(toLocalFileUrl(filePath))
      } else {
        setPersistFailed(true) // write unavailable → srcdoc fallback below
      }
    })
    return () => {
      stale = true
    }
  }, [doc, streaming])

  useEffect(() => {
    function onMessage(e: MessageEvent): void {
      if (e.source !== iframeRef.current?.contentWindow) return
      const data = e.data as { type?: string; height?: number; width?: number; vw?: number } | null
      // PLAN-ui-surface-webs: a pm-table row click posts the workspace path
      // (and optional line) here; the host validates and opens the preview
      // pane. The frame stays opaque-origin — this message is the only channel.
      if (data?.type === 'pm-open-file') {
        const target = parseOpenFileMessage(data)
        if (target) openInPreviewPane(target.path, target.line !== undefined ? { mode: 'line', line: target.line } : undefined)
        return
      }
      if (data?.type === 'pm-html-card-height' && typeof data.height === 'number') {
        setBodyHeight(Math.max(CARD_MIN_HEIGHT, data.height))
        // Narrowed into a local: TS drops `typeof` narrowing inside the
        // setState callback below.
        const rawWidth = data.width
        if (typeof rawWidth === 'number' && Number.isFinite(rawWidth)) {
          setBodyWidth((prev) => {
            const next = Math.max(CARD_MIN_WIDTH, Math.ceil(rawWidth))
            if (prev === null) {
              // Ink reaching/exceeding the viewport is full-bleed or overflow,
              // not a hug: the full column IS the right width (null keeps
              // width:100%, max-width clamps overflow display) — and the card
              // keeps tracking the column on window resize, which a stored px
              // width would freeze.
              if (typeof data.vw === 'number' && Math.ceil(rawWidth) >= data.vw) return null
              return next
            }
            // A shrink measured at a viewport far from the rendered one is a
            // leftover layout (WIDTH_STALE_VW_SLACK_PX has the trap story).
            const rendered = rootRef.current?.getBoundingClientRect().width ?? 0
            if (typeof data.vw === 'number' && rendered > 0 && Math.abs(data.vw - rendered) > WIDTH_STALE_VW_SLACK_PX) return prev
            if (next > prev) return next
            return prev - next >= WIDTH_SHRINK_HYSTERESIS_PX ? next : prev
          })
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [])

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    },
    [],
  )

  const onCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      console.warn('[HtmlArtifactCard] copy failed', err)
    }
  }

  const onOpenInBrowser = async (): Promise<void> => {
    // Persist the BUILT document, not the raw fence body: the Web Components
    // runtime + CSP shell must ride along or every pm-* tag renders unstyled.
    const filePath = await persistHtmlCopy(doc)
    if (!filePath) {
      // 写盘失败曾静默无反应（full_20261011 M1-P2-3/X5）——「打开」没打开，
      // 用户只当按钮坏了。
      reportSilentFailure('html-card-open', new Error('persistHtmlCopy returned null'))
      return
    }
    // Windows file: URIs are file:///C:/… — the same conversion
    // file-ops.ts svcCopyFile does.
    void window.electronAPI.openExternal(`file:///${filePath.replace(/\\/g, '/')}`)
  }

  const onOpenInPreview = async (): Promise<void> => {
    // Same reason as onOpenInBrowser: the preview pane loads this file
    // directly, so it needs the built document (runtime injected).
    const filePath = await persistHtmlCopy(doc)
    if (!filePath) {
      reportSilentFailure('html-card-open', new Error('persistHtmlCopy returned null'))
      return
    }
    openInPreviewPane(filePath)
  }

  // JPEG export: main re-renders the card's tmp html copy in a hidden window
  // and captures it (html-card-capture.ts) — the frame itself is opaque-origin
  // and cannot be snapshotted from here. The FULL settled built document `doc`
  // is what gets exported (with the Web Components runtime + CSP shell; not
  // the throttled streaming snapshot, and unclipped by the card's height cap);
  // the frame's current width rides along so a fragment's full-bleed layout
  // exports at the width the user actually saw.
  const onExportImage = async (): Promise<void> => {
    const htmlPath = await persistHtmlCopy(doc)
    if (!htmlPath) {
      reportSilentFailure('html-card-export', new Error('persistHtmlCopy returned null'))
      return
    }
    const { filePath: destination, canceled } = await window.electronAPI.showSaveDialog({
      defaultName: exportDefaultName(),
      filters: [{ name: 'JPEG', extensions: ['jpg'] }],
    })
    if (canceled || !destination) return
    setExporting(true)
    try {
      const res = await window.electronAPI.exportHtmlCardImage({
        htmlPath,
        destination,
        width: iframeRef.current?.clientWidth ?? undefined,
      })
      if (res.success) {
        notify.success(t('htmlCard.exported'))
      } else {
        notify.error(`${t('htmlCard.exportFailed')}: ${res.error ?? ''}`)
      }
    } catch (err) {
      notify.error(`${t('htmlCard.exportFailed')}: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setExporting(false)
    }
  }

  // 2027-01-02 user ruling: while the fence streams, show ONLY a calm
  // "生成中…" placeholder — never the half-written code or a partial iframe.
  if (streaming) {
    return (
      <div
        data-html-artifact-card=""
        data-testid="html-card-streaming"
        className="pm-html-card"
        style={{ position: 'relative', margin: '8px auto', border: '1px solid transparent', maxWidth: '100%' }}
      >
        <div className="pm-html-card-streaming">
          <LoadingOutlined spin style={{ fontSize: 13, color: 'var(--pm-link)' }} />
          <span>{t('htmlCard.streaming')}</span>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={rootRef}
      data-html-artifact-card=""
      className={`pm-html-card${chromeOn ? ' pm-html-card-on' : ''}${chromeFlipped ? ' pm-html-card-flip' : ''}`}
      onMouseEnter={chromeEnter}
      onMouseLeave={chromeLeave}
      style={{
        position: 'relative',
        // 等宽三卡（2026-12-31，user「ask user、ui卡片、html卡片，三者要等宽，
        // 都要居中」）：可用宽由 prose 的 12/12 内收给足；auto 使贴宽（hug）
        // 变窄时水平居中，满宽时 auto 是 no-op。
        margin: '8px auto',
        border: '1px solid transparent',
        // 2027-01-02 user ruling: square corners — rounded-rectangle card
        // shells read as an AI-generated card; the frame is clipped square.
        // The width hug (see the header comment): px from the frame's ink
        // report, never past the column (max-width does the upper clamp — the
        // px value itself may be an overflow report beyond the viewport). The
        // source tab keeps the full column regardless of the preview's hug.
        width: view === 'preview' ? (bodyWidth ?? undefined) : undefined,
        maxWidth: '100%',
      }}
    >
      <div className="pm-html-card-float">
        <div className="pm-html-card-toolbar" style={{ userSelect: 'none' }}>
          <TabButton active={view === 'preview'} onClick={() => setView('preview')}>
            {t('htmlCard.preview')}
          </TabButton>
          <TabButton active={view === 'code'} onClick={() => setView('code')}>
            {t('htmlCard.code')}
          </TabButton>
          <span style={{ width: 1, height: 14, background: 'var(--pm-border-soft)' }} />
          <Tooltip title={copied ? t('htmlCard.copied') : t('htmlCard.copy')}>
            <Button size="small" type="text" icon={<CopyOutlined />} aria-label={t('htmlCard.copy')} onClick={() => void onCopy()} />
          </Tooltip>
          <Tooltip title={t('htmlCard.openInBrowser')}>
            <Button size="small" type="text" icon={<ChromeOutlined />} aria-label={t('htmlCard.openInBrowser')} onClick={() => void onOpenInBrowser()} />
          </Tooltip>
          <Tooltip title={t('htmlCard.openInPreview')}>
            <Button size="small" type="text" icon={<ExpandOutlined />} aria-label={t('htmlCard.openInPreview')} onClick={() => void onOpenInPreview()} />
          </Tooltip>
          <Tooltip title={t('htmlCard.exportImage')}>
            <Button
              size="small"
              type="text"
              icon={<FileImageOutlined />}
              aria-label={t('htmlCard.exportImage')}
              loading={exporting}
              onClick={() => void onExportImage()}
            />
          </Tooltip>
        </div>
      </div>
      <div className="pm-html-card-body">
        {view === 'preview' ? (
          // Opaque-origin sandbox: see the header comment. `#fff` matches
          // HtmlPreview — card content is designed light regardless of theme.
          <iframe
            ref={iframeRef}
            title={t('htmlCard.title')}
            sandbox={HTML_ARTIFACT_SANDBOX}
            src={frameUrl ?? undefined}
            srcDoc={frameUrl === null && (!CAN_PERSIST || persistFailed) ? doc : undefined}
            style={{
              display: 'block',
              width: '100%',
              height: bodyHeight ?? CARD_DEFAULT_HEIGHT,
              border: 'none',
              background: '#fff',
            }}
          />
        ) : (
          <pre
            style={{
              margin: 0,
              padding: 12,
              background: 'var(--pm-code-bg)',
              color: 'var(--pm-text-body)',
              fontSize: 13,
              lineHeight: 1.55,
              maxHeight: CODE_VIEW_MAX_HEIGHT,
              overflow: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {code}
          </pre>
        )}
      </div>
    </div>
  )
}
