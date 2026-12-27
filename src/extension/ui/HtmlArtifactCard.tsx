/** The panel's mirror of the desktop's HtmlArtifactCard (components/chat):
 *  a ```html fence is a deliverable to preview, not code to read — the model
 *  emits a self-contained static HTML fragment (the system prompt teaches
 *  exactly that) and both surfaces show it as an inline sandboxed preview card
 *  with the source one tab away. The dispatch (splitHtmlFences in
 *  ui/markdown.ts) feeds this component from MarkdownBlock.
 *
 * What is mirrored value-for-value: the opaque-origin sandbox flags, the frame
 * document (buildCardDocument from shared/preview/html-inject — the same
 * fragment shell, full-document pass-through, meta-CSP strip and height
 * reporter), the height clamp [48, 800] driven by postMessage with a source
 * check, the 1s streaming-snapshot quantization, and the hover chrome —
 * JS-driven (mouseenter/leave + leave-grace), NOT :hover: the pointer over
 * the iframe belongs to the frame's document, so a CSS hover gate on the card
 * drops the toolbar the moment the pointer crosses onto the preview; the
 * outside toolbar flips to the inside corners when a scrolling ancestor (the
 * transcript scroller) leaves it no headroom.
 *
 * What is deliberately different: the frame rides `srcdoc` — the desktop's
 * `local-file:` URL is the app's own protocol and does not exist in a web
 * page, so a page with a strict CSP will refuse the fragment's inline scripts
 * (preview goes static, height falls back to the default; the sandbox keeps
 * it contained either way). The toolbar carries 预览/源码/在浏览器打开/复制
 * (2026-10-31: the open button rides about:blank + document.write — see
 * onOpenInBrowser for why blob:/data: are not viable); only 预览面板 stays
 * desktop-only (electronAPI), the same reason the
 * action row here is the viewOnly variant. Strings are the desktop's own zh
 * values (i18n/locales/zh.ts htmlCard); the toolbar palette literals are the
 * light-theme resolutions of the desktop's vars (palette.ts: --pm-tile-bg
 * #fafbfc, --pm-border-soft #e8e8e8, --pm-text-strong #333, --pm-text-muted
 * #999). */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { buildCardDocument, HTML_ARTIFACT_SANDBOX } from '../../shared/preview/html-inject'
import { Icon } from './icons'

const CARD_MIN_HEIGHT = 48
const CARD_MAX_HEIGHT = 800
const CARD_DEFAULT_HEIGHT = 280
/** Width-hug floor + shrink damping + stale-viewport gate — hand-mirrored
 *  from the desktop card (WIDTH_SHRINK_HYSTERESIS_PX / WIDTH_STALE_VW_SLACK_PX
 *  there have the runaway and stale-layout stories). */
const CARD_MIN_WIDTH = 120
const WIDTH_SHRINK_HYSTERESIS_PX = 24
const WIDTH_STALE_VW_SLACK_PX = 40
const STREAM_PREVIEW_MIN_INTERVAL = 1000
const CHROME_LEAVE_GRACE_MS = 150
const CHROME_FLIP_HEADROOM_PX = 48

/** Clipboard write with the textarea fallback (pages that deny the async API
 *  to an unfocused content script). Same shape as MessageBlocks' copyText. */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      ;(document.body ?? document.documentElement).appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}

export function HtmlArtifactCard({ code, streaming }: { code: string; streaming: boolean }): React.JSX.Element {
  const [view, setView] = useState<'preview' | 'code'>('preview')
  const [bodyHeight, setBodyHeight] = useState<number | null>(null)
  const [bodyWidth, setBodyWidth] = useState<number | null>(null)
  const [copied, setCopied] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const copiedTimerRef = useRef<number | null>(null)

  // Hover chrome with a leave-grace, JS-driven — see the header comment. The
  // flip check walks the shadow-tree ancestors exactly like the desktop's:
  // every scrolling/clipping ancestor's top edge cuts an outside toolbar
  // crossing it.
  const [chromeOn, setChromeOn] = useState(false)
  const [chromeFlipped, setChromeFlipped] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const chromeTimerRef = useRef<number | null>(null)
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
    if (chromeTimerRef.current !== null) window.clearTimeout(chromeTimerRef.current)
    chromeTimerRef.current = null
    measureChromeFlip()
    setChromeOn(true)
  }, [measureChromeFlip])
  const chromeLeave = useCallback(() => {
    if (chromeTimerRef.current !== null) window.clearTimeout(chromeTimerRef.current)
    chromeTimerRef.current = window.setTimeout(() => setChromeOn(false), CHROME_LEAVE_GRACE_MS)
  }, [])
  // Scroll events don't bubble and the scroller is an ancestor; capture phase.
  // Same bounds as the desktop card (full_20261011 M1-P1-1): only the card's
  // own ancestor scrollers can change the verdict (the page's other scrollers
  // early-return — this listener sees EVERY scroll on the host page), and
  // bursts coalesce to one measure per frame.
  const scrollFlipRafRef = useRef<number | null>(null)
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
      scrollFlipRafRef.current = window.requestAnimationFrame(() => {
        scrollFlipRafRef.current = null
        measureChromeFlip()
      })
    }
    // The listener rides the card's OWN ROOT NODE — the panel's ShadowRoot
    // (the desktop mirror's getRootNode() is the document there). Scroll
    // events are non-composed and never cross a shadow boundary, so a window
    // capture listener never sees the transcript scroller inside this shadow
    // tree — measured, only a ShadowRoot-capture listener receives it. Same
    // code both sides keeps the mirror honest.
    const rootNode = rootRef.current?.getRootNode()
    if (!rootNode) return
    rootNode.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', measureChromeFlip)
    return () => {
      if (scrollFlipRafRef.current !== null) window.cancelAnimationFrame(scrollFlipRafRef.current)
      scrollFlipRafRef.current = null
      rootNode.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', measureChromeFlip)
    }
  }, [chromeOn, measureChromeFlip])
  useEffect(
    () => () => {
      if (chromeTimerRef.current !== null) window.clearTimeout(chromeTimerRef.current)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    },
    [],
  )

  // The streaming snapshot: every srcdoc swap reloads the frame, so during the
  // stream the preview advances at most once a second; the settled render is
  // the full text, once.
  const lastSwapRef = useRef({ text: '', at: 0 })
  const [shown, setShown] = useState(code)
  useEffect(() => {
    if (!streaming) {
      setShown(code)
      return
    }
    const last = lastSwapRef.current
    if (code === last.text) return
    const now = performance.now()
    if (now - last.at >= STREAM_PREVIEW_MIN_INTERVAL) {
      lastSwapRef.current = { text: code, at: now }
      setShown(code)
    }
  }, [code, streaming])
  const doc = useMemo(() => buildCardDocument(shown), [shown])

  // Height + width reporting. The content script listens on the page's window
  // — the frame posts to `parent` — and the source check keeps a hostile page
  // (or a hostile fragment elsewhere on it) from moving this card.
  useEffect(() => {
    function onMessage(e: MessageEvent): void {
      if (e.source !== iframeRef.current?.contentWindow) return
      const data = e.data as { type?: string; height?: number; width?: number; vw?: number } | null
      if (data?.type === 'pm-html-card-height' && typeof data.height === 'number') {
        setBodyHeight(Math.min(CARD_MAX_HEIGHT, Math.max(CARD_MIN_HEIGHT, data.height)))
        const rawWidth = data.width
        if (typeof rawWidth === 'number' && Number.isFinite(rawWidth)) {
          setBodyWidth((prev) => {
            const next = Math.max(CARD_MIN_WIDTH, Math.ceil(rawWidth))
            if (prev === null) {
              // Ink reaching/exceeding the viewport is full-bleed or overflow,
              // not a hug — keep the full panel width (see the desktop card).
              if (typeof data.vw === 'number' && Math.ceil(rawWidth) >= data.vw) return null
              return next
            }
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

  const onCopy = (): void => {
    void copyToClipboard(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500)
    })
  }

  // 在浏览器打开（2026-10-31 交付物5）。主路径 = about:blank + document.write:
  // 顶层导航到 blob:/data: URL 都被 Chrome 拦死,SW 里的 blob URL 又有生命周期
  // 撤销风险,只有「开空白窗再写入」在内容脚本里是可靠的。诚实边界:about:blank
  // 继承 opener 页的 CSP——严格 CSP 页上新窗口的 inline 脚本可能被杀,与 srcdoc
  // 静帧是同族限制(见文件头),按钮不承诺脚本可跑。写入的是完整帧文档
  // (buildCardDocument),不是裸 fence 体,高度上报脚本在新窗口里无害。
  const onOpenInBrowser = useCallback((): void => {
    const win = window.open('about:blank', '_blank')
    if (!win) return
    win.document.open()
    win.document.write(buildCardDocument(code))
    win.document.close()
  }, [code])

  return (
    <div
      ref={rootRef}
      data-html-artifact-card=""
      className={`pm-html-card${chromeOn ? ' pm-html-card-on' : ''}${chromeFlipped ? ' pm-html-card-flip' : ''}`}
      onMouseEnter={chromeEnter}
      onMouseLeave={chromeLeave}
      style={{
        // The width hug (same shape as the desktop card): px from the frame's
        // ink report, never past the panel width; the source tab keeps the
        // full panel regardless of the preview's hug.
        width: view === 'preview' ? (bodyWidth ?? undefined) : undefined,
        maxWidth: '100%',
      }}
      onFocusCapture={() => {
        // 聚焦延迟到下一帧再测量/显示：点击聚焦会触发 mousedown→focus→mouseup，
        // 在 focus 里同步改变 flip 会把工具栏从点击点挪走、吞掉随后那次 click
        // （probe-panel-state 的「在浏览器打开」因此曾打不开新标签页）。
        if (chromeTimerRef.current !== null) {
          window.clearTimeout(chromeTimerRef.current)
          chromeTimerRef.current = null
        }
        window.requestAnimationFrame(() => {
          measureChromeFlip()
          setChromeOn(true)
        })
      }}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) chromeLeave()
      }}
    >
      {streaming && (
        <div className="pm-html-card-stream">
          <span className="pm-html-card-badge">生成中…</span>
        </div>
      )}
      <div className="pm-html-card-float">
        <div className="pm-html-card-toolbar">
          <button aria-pressed={view === 'preview'} className={`pm-html-card-tab${view === 'preview' ? ' pm-html-card-tab-on' : ''}`} onClick={() => setView('preview')}>
            预览
          </button>
          <button aria-pressed={view === 'code'} className={`pm-html-card-tab${view === 'code' ? ' pm-html-card-tab-on' : ''}`} onClick={() => setView('code')}>
            源码
          </button>
          <span className="pm-html-card-sep" />
          <button className="pm-html-card-icon-btn" title="在浏览器打开" aria-label="在浏览器打开" onClick={onOpenInBrowser}>
            <Icon name="external" />
          </button>
          <button className="pm-html-card-icon-btn" title={copied ? '已复制' : '复制源码'} aria-label={copied ? '已复制' : '复制源码'} onClick={onCopy}>
            <Icon name={copied ? 'check' : 'copy'} />
          </button>
        </div>
      </div>
      <div className="pm-html-card-body">
        {view === 'preview' ? (
          // Opaque-origin sandbox — no allow-same-origin, so the fragment gets
          // its own origin: no cookies, no localStorage, no page DOM. Scripts
          // and forms still run (the cards are meant to be interactive);
          // `#fff` matches the desktop card (content is designed light).
          <iframe
            ref={iframeRef}
            title="HTML 预览"
            sandbox={HTML_ARTIFACT_SANDBOX}
            srcDoc={doc}
            style={{
              display: 'block',
              width: '100%',
              height: bodyHeight ?? CARD_DEFAULT_HEIGHT,
              border: 'none',
              background: '#fff',
            }}
          />
        ) : (
          <pre className="pm-html-card-code">{code}</pre>
        )}
      </div>
    </div>
  )
}
