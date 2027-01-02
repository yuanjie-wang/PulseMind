import { UI_RUNTIME_SCRIPT } from '../ui-surface/runtime-source.generated'

// ── Preview-copy string surgery (PLAN-html-element-edit D2, §2.1) ──
// Pure transforms shared by the main-process protocol handler (which owns the
// picker script source) and the probe harness (which rebuilds preview copies
// over stubbed fixtures). No node imports: both a main bundle and a browser
// bundle swallow this file.

/** True when the URL asks for the element-editable preview copy. */
export function isPreviewUrl(url: string): boolean {
  try {
    return new URL(url).searchParams.get('pmPreview') === '1'
  } catch {
    return false
  }
}

/** Remove <meta http-equiv="Content-Security-Policy"> tags. local-file has
 *  no response headers, so meta is the only CSP vector — without stripping
 *  it, strictly-CSP pages would silently refuse to run the picker. */
export function stripCspMeta(html: string): string {
  return html.replace(/<meta\b[^>]*>/gi, (tag) =>
    /http-equiv\s*=\s*["']?content-security-policy["']?/i.test(tag) ? '' : tag,
  )
}

/** Inject a snippet before the last </body> (or append when a page omits it —
 *  the parser hoists trailing content into body either way). */
export function injectBeforeBodyClose(html: string, snippet: string): string {
  const bodyCloser = /<\/body\s*>/gi
  let last: RegExpExecArray | null = null
  let match: RegExpExecArray | null
  while ((match = bodyCloser.exec(html)) !== null) last = match
  if (last) return `${html.slice(0, last.index)}${snippet}${html.slice(last.index)}`
  return `${html}${snippet}`
}

/** Inject the picker IIFE before the last </body> (or append when a page
 *  omits it — the parser hoists the script into body either way). */
export function injectPickerScript(html: string, pickerScript: string): string {
  return injectBeforeBodyClose(html, `<script id="pm-picker-script">${pickerScript}</script>`)
}

/** The nonce placeholder inside the generated PICKER_SCRIPT (the picker
 *  source carries it as a string literal). buildPreviewCopy replaces it with
 *  the parent's per-mount nonce before serving; an unserved literal can only
 *  produce messages the parent rejects. */
export const PICKER_NONCE_TOKEN = '__PM_NONCE__'

/** Stamp the per-mount nonce into the picker source. The bundler emits the
 *  placeholder as a QUOTED literal (either quote style), so the replacement
 *  consumes the quotes too — replacing the bare token would leave
 *  `""nonce""` behind, a syntax error in every served page. */
export function withPickerNonce(pickerScript: string, nonce: string | undefined): string {
  const value = JSON.stringify(nonce ?? '')
  return pickerScript
    .split(`"${PICKER_NONCE_TOKEN}"`)
    .join(value)
    .split(`'${PICKER_NONCE_TOKEN}'`)
    .join(value)
}

/** The full preview copy for a file's text: CSP stripped, picker injected.
 *  Injection happens ONLY on the served copy — the disk file is never
 *  touched (D3). Both edits land after the last real body element, so the
 *  picker's element indices still match the untouched disk source (D4). */
export function buildPreviewCopy(html: string, pickerScript: string, nonce?: string): string {
  return injectPickerScript(stripCspMeta(html), withPickerNonce(pickerScript, nonce))
}

// ── HTML artifact card document (PLAN-html-card; chat + extension panel) ──

/** A full HTML document the model wrote as a page, not a fragment. */
export const HTML_ARTIFACT_FULL_DOCUMENT = /<!doctype html|<html[\s>]/i

/** The artifact card's iframe sandbox — ONE constant for the desktop chat card
 *  and the extension panel card (full_20261011 X4/P1#30). FOUR flags is a
 *  ruling, not an oversight: the artifact preview exists to exhibit
 *  MODEL-GENERATED interactive HTML, where forms, window.open and alert()
 *  demos are legitimate content. The other preview surfaces (HtmlPreview,
 *  ToolRunner, ToolWorkspace) render user files / tool output and stay
 *  scripts-only on purpose. The two cards previously hand-copied this string,
 *  which is exactly how parity drift starts — consume the constant. */
export const HTML_ARTIFACT_SANDBOX = 'allow-scripts allow-popups allow-forms allow-modals'

/**
 * The artifact card's own CSP — the code-level half of the system prompt's
 * 「no external network resources」 rule (2026-10-27): the prompt taught the
 * model to keep fragments self-contained, and nothing enforced it, so a
 * fragment referencing a CDN silently loaded (or silently broke for an
 * offline user, or silently exfiltrated via fetch). The card document now
 * carries its own policy: inline script/style survive (the model's demos and
 * the measure script are both inline — a stricter policy would kill every
 * card), `data:` covers the one sanctioned embedding vector, and EVERYTHING
 * network-shaped falls to `default-src 'none'`. Form/link navigations are
 * deliberately outside the policy: they are user-visible frame navigations,
 * not silent resource loads, and `form-action 'none'` would also break the
 * legitimate self-submitting demo.
 */
export const HTML_CARD_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: local-file:; media-src data:; font-src data:"

/**
 * Inject the card CSP meta into a full document. Chromium's parser hoists a
 * meta that appears before head content into the head, so the insertion
 * point only has to dodge two traps: NEVER before `<!doctype>` (content
 * ahead of the doctype flips the document to quirks mode and shifts every
 * measurement the card's layout relies on), and the meta must ride ahead of
 * any body content (a body-placed CSP meta is ignored). Covers the three
 * real shapes: doctype-first, bare `<html>`-first, and headless leftovers.
 */
export function injectCardCsp(html: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_CARD_CSP}">`
  const doctype = html.match(/^\s*<!doctype[^>]*>/i)
  if (doctype) return html.slice(0, doctype[0].length) + meta + html.slice(doctype[0].length)
  const htmlOpen = html.match(/^\s*<html[^>]*>/i)
  if (htmlOpen) return html.slice(0, htmlOpen[0].length) + meta + html.slice(htmlOpen[0].length)
  return meta + html
}

/** The script a FRAGMENT gets wrapped with: reports the document's CONTENT
 *  size — height AND width — to the card (the message type is namespaced and
 *  source-checked card-side, so a hostile frame can only move the card it
 *  lives in; "height" in the type is historical, the payload carries both).
 *  Shared verbatim by the desktop card and the extension panel — the frame
 *  must report size the same way on both surfaces.
 *
 *  Why not `document.documentElement.scrollHeight` (the original expression):
 *  the scrolling element's scrollHeight is floored by the iframe's CURRENT
 *  viewport height. A 60px fragment inside the 280px default frame reported
 *  280, so the card never shrank below its default (and once a card grew it
 *  could never shrink back — the parent only ever saw the viewport floor).
 *  Standards mode measures `documentElement.getBoundingClientRect().height`
 *  (root auto height = content, margins included, NOT viewport-floored) plus
 *  `body.scrollHeight` (catches absolutely-positioned overflow); quirks-mode
 *  no-doctype documents floor the root rect the same way, so when their scroll
 *  size fits the viewport we measure the rendered content bottom directly.
 *
 *  The width is the INK-aware right edge (`contentRight`): text rects plus
 *  boxes that actually PAINT (non-transparent background/border/shadow,
 *  replaced and form-control elements). Why not `scrollWidth` — the same
 *  viewport-floor trap as scrollHeight, a narrow fragment inside the
 *  full-width column would report the column and the card could never hug;
 *  and why not every element rect — a bare <p>/<div> stretches to the
 *  viewport but paints nothing, so counting bare blocks would pin every card
 *  at full width again. Overflowing ink reports MORE than the viewport,
 *  which is how the card learns to grow (display still clamps at the
 *  column's max-width). The body itself is not walked (like contentBottom):
 *  its background fills whatever viewport the card gives the frame, so it
 *  must not vote on the width.
 *
 *  Two frame-side guards keep the width loop honest (the width measurement
 *  DEPENDS on the width the card applies — a report can describe an outdated
 *  layout, height never can): s() posts nothing before the first real layout
 *  (`clientWidth > 0` — the parse-time 0-report used to hit the card's width
 *  floor and re-cramp the frame before the accurate load report landed), and
 *  every payload carries `vw`, the viewport the measurement was taken at, so
 *  the card can drop shrink reports describing a viewport it already moved
 *  off (WIDTH_STALE_VW_SLACK_PX over there). */
export const HTML_CARD_MEASURE_SCRIPT = `<script>(function(){var contentBottom=function(){var b=document.body;if(!b)return 0;var m=0,r=document.createRange();var walk=function(n){if(n.nodeType===3){r.selectNodeContents(n);var rs=r.getClientRects();for(var i=0;i<rs.length;i++)m=Math.max(m,rs[i].bottom+window.pageYOffset)}else if(n.nodeType===1){var t=n.tagName;if(t!=='SCRIPT'&&t!=='STYLE'&&t!=='LINK'&&t!=='META'){var br=n.getBoundingClientRect();if(br.width||br.height)m=Math.max(m,br.bottom+window.pageYOffset)}for(var c=n.firstChild;c;c=c.nextSibling)walk(c)}};for(var c=b.firstChild;c;c=c.nextSibling)walk(c);return m+(parseFloat(getComputedStyle(b).paddingBottom)||0)};var contentRight=function(){var b=document.body;if(!b)return 0;var m=0,r=document.createRange();var inked=function(n){var t=n.tagName;if(t==='IMG'||t==='SVG'||t==='VIDEO'||t==='CANVAS'||t==='EMBED'||t==='OBJECT'||t==='IFRAME'||t==='INPUT'||t==='TEXTAREA'||t==='SELECT'||t==='BUTTON')return true;var cs;try{cs=getComputedStyle(n)}catch(e){return false}if(!cs)return false;if((parseFloat(cs.borderTopWidth)||0)>0||(parseFloat(cs.borderRightWidth)||0)>0||(parseFloat(cs.borderBottomWidth)||0)>0||(parseFloat(cs.borderLeftWidth)||0)>0)return true;var bc=cs.backgroundColor;if(bc){if(bc.lastIndexOf('rgba',0)===0){if(parseFloat(bc.split(',')[3])>0)return true}else if(bc!=='transparent')return true}if(cs.backgroundImage&&cs.backgroundImage!=='none')return true;if(cs.boxShadow&&cs.boxShadow!=='none')return true;return false};var walk=function(n){if(n.nodeType===3){r.selectNodeContents(n);var rs=r.getClientRects();for(var i=0;i<rs.length;i++)m=Math.max(m,rs[i].right)}else if(n.nodeType===1){var t=n.tagName;if(t!=='SCRIPT'&&t!=='STYLE'&&t!=='LINK'&&t!=='META'){if(inked(n)){var br=n.getBoundingClientRect();if(br.width||br.height)m=Math.max(m,br.right)}for(var c=n.firstChild;c;c=c.nextSibling)walk(c)}}};for(var c=b.firstChild;c;c=c.nextSibling)walk(c);return m+(parseFloat(getComputedStyle(b).paddingRight)||0)};var measure=function(){var de=document.documentElement,b=document.body;if(!b)return 0;var h=0;if(document.compatMode==='CSS1Compat'){h=Math.max(de.getBoundingClientRect().height,b.scrollHeight)}else{var vp=de.clientHeight||window.innerHeight||0;var sc=Math.max(de.scrollHeight,b.scrollHeight||0);h=sc>vp?sc:contentBottom()}return Math.ceil(h)};var s=function(){var v=document.documentElement.clientWidth;if(!v)return;try{parent.postMessage({type:'pm-html-card-height',height:measure(),width:Math.ceil(contentRight()),vw:v},'*')}catch(e){}};window.addEventListener('load',s);document.addEventListener('DOMContentLoaded',s);window.addEventListener('resize',s);if('ResizeObserver' in window){new ResizeObserver(s).observe(document.documentElement)}s()})()</script>`

/** The prebuilt Web Components runtime (PLAN-ui-surface-webs): injected into
 *  every card document at the end of the body, so plain HTML cards behave
 *  exactly as before and `pm-*` tags upgrade once the tree is parsed. Inline
 *  script is allowed by HTML_CARD_CSP (`script-src 'unsafe-inline'`), same as
 *  the model's own demos and the measure script. */
export const HTML_CARD_UI_RUNTIME_SCRIPT = `<script id="pm-ui-runtime">${UI_RUNTIME_SCRIPT}</script>`

/** Build the frame's document. Both shapes report height: fragments get a
 *  zero-margin shell carrying the measure script; full documents keep their
 *  markup and get the script injected before the last </body> (appended when
 *  the page omits it — the parser hoists it into body either way). Both get
 *  the meta CSP stripped first — local-file and srcdoc frames alike take their
 *  only CSP from the document itself, and a strict one would kill the model's
 *  own inline scripts AND the measure script (height back to the default,
 *  clipped) — then receive the APP's CSP (HTML_CARD_CSP): stripping replaces
 *  the model's policy, it does not leave the frame policy-free. */
export function buildCardDocument(code: string, opts?: { locale?: 'zh' | 'en' }): string {
  const injections = HTML_CARD_UI_RUNTIME_SCRIPT + HTML_CARD_MEASURE_SCRIPT
  if (HTML_ARTIFACT_FULL_DOCUMENT.test(code)) return injectBeforeBodyClose(injectCardCsp(stripCspMeta(code)), injections)
  const lang = opts?.locale === 'en' ? 'en' : 'zh-CN'
  return [
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${HTML_CARD_CSP}">`,
    '<style>html,body{margin:0;padding:0}</style></head><body>',
    stripCspMeta(code),
    injections,
    '</body></html>',
  ].join('')
}
