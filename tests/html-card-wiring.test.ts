/**
 * Source scans for the HTML artifact card wiring (vitest here is node-env;
 * the renderer cannot mount). Non-vacuity: every asserted literal is one whose
 * removal is exactly the silent breakage it guards — dropping the sandbox
 * flags, moving the html dispatch behind the highlighter (or losing it), or
 * cutting the prompt section fails its own assertion.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = join(__dirname, '..')
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8')

describe('html artifact card wiring', () => {
  const codeBlock = read('src/renderer/src/components/chat/CodeBlock.tsx')
  const card = read('src/renderer/src/components/chat/HtmlArtifactCard.tsx')
  const prompt = read('src/renderer/src/agent/system-prompt-builder.ts')
  const SHARED = read('src/shared/preview/html-inject.ts')

  it('CodeBlock dispatches html fences to the card BEFORE the highlighter', () => {
    expect(codeBlock).toContain('isHtmlFenceLang(lang)')
    expect(codeBlock).toContain("streaming={streamStatus === 'loading'}")
    const cardBranch = codeBlock.indexOf('isHtmlFenceLang(lang)')
    const highlighter = codeBlock.indexOf('resolveCodeLang(lang)')
    expect(cardBranch).toBeGreaterThan(-1)
    expect(highlighter).toBeGreaterThan(-1)
    expect(cardBranch).toBeLessThan(highlighter)
  })

  it('the card iframe is sandboxed opaque-origin — never allow-same-origin', () => {
    // The four flags ride the shared constant now (full_20261011 X4); the
    // value itself is pinned in html-artifact-card.test.ts.
    expect(card).toContain('sandbox={HTML_ARTIFACT_SANDBOX}')
    expect(card).not.toContain('allow-same-origin')
  })

  it('fragments AND full documents get the height reporter; meta CSP is stripped off the served copy', () => {
    expect(card).toContain('pm-html-card-height')
    // buildCardDocument (with the full-document test, the measure script and
    // the meta-CSP strip) lives in shared/preview/html-inject — the extension
    // panel builds the same frame document and may not import this file.
    expect(card).toContain("from '../../../../shared/preview/html-inject'")
    expect(SHARED).toContain('HTML_ARTIFACT_FULL_DOCUMENT')
    expect(SHARED).toContain('pm-html-card-height')
    expect(SHARED).toContain('stripCspMeta')
    expect(SHARED).toContain('injectBeforeBodyClose')
  })

  it('both cards hug the reported width with the same damping (2026-12-27, desktop ⇄ panel)', () => {
    // The width hug is hand-mirrored (the panel may not import the desktop
    // file) — the mirror must keep the handler shape, the damping constant
    // and the preview-only gating on the same line, or the two surfaces
    // drift (the exact parity drift the shared measure script exists to
    // prevent on the frame side).
    const ext = read('src/extension/ui/HtmlArtifactCard.tsx')
    for (const [name, src] of [
      ['desktop', card],
      ['extension', ext],
    ] as const) {
      expect(src, name).toContain('CARD_MIN_WIDTH')
      expect(src, name).toContain('WIDTH_SHRINK_HYSTERESIS_PX')
      expect(src, name).toContain("typeof rawWidth === 'number' && Number.isFinite(rawWidth)")
      // Full-bleed/overflow ink keeps the full column (never a stored px hug).
      expect(src, name).toContain('if (typeof data.vw === \'number\' && Math.ceil(rawWidth) >= data.vw) return null')
      expect(src, name).toContain("typeof data.vw === 'number' && rendered > 0 && Math.abs(data.vw - rendered) > WIDTH_STALE_VW_SLACK_PX")
      expect(src, name).toContain('const next = Math.max(CARD_MIN_WIDTH, Math.ceil(rawWidth))')
      expect(src, name).toContain('if (next > prev) return next')
      expect(src, name).toContain('return prev - next >= WIDTH_SHRINK_HYSTERESIS_PX ? next : prev')
      // The hug applies to the preview only — the source tab keeps the column.
      expect(src, name).toContain("view === 'preview' ? (bodyWidth ?? undefined) : undefined")
    }
  })

  it('the frame carries the APP CSP — 「no external resources」 is enforced, not taught (2026-10-27)', () => {
    // The policy constant + its injector live beside buildCardDocument so both
    // surfaces (chat card, extension panel) inherit the enforcement for free.
    expect(SHARED).toContain('HTML_CARD_CSP')
    expect(SHARED).toContain("default-src 'none'")
    expect(SHARED).toContain('injectCardCsp')
    // Both build paths consume it: the fragment shell (direct) and the full
    // document (injectCardCsp after the strip).
    expect(SHARED).toMatch(/injectCardCsp\(stripCspMeta\(code\)\)/)
    expect((SHARED.match(/HTML_CARD_CSP/g) ?? []).length).toBeGreaterThanOrEqual(2)
  })

  it('the chrome is hover-only and floats OUTSIDE the card (2026-10-09 ruling)', () => {
    // Hover state is JS-driven with a leave-grace (`.pm-html-card-on`), NOT a
    // CSS :hover gate — :hover flips pointer-events in the same frame hover
    // is lost, deadlocking a pointer that jumped past the toolbar's hit box.
    expect(card).toContain('pm-html-card-on')
    expect(card).toContain('CHROME_LEAVE_GRACE_MS')
    // No hover border (second ruling the same day): the root's border stays
    // transparent always — the flip machinery must not come back.
    expect(card).toContain("border: '1px solid transparent'")
    expect(card).not.toContain('--pm-card-border')
    // The toolbar sits at bottom:100% — entirely ABOVE the card. The root
    // must NOT clip it: the overflow:clip lives on .pm-html-card-body. This
    // is the shape that silently dies if someone re-adds overflow:hidden to
    // the root "for the corners".
    expect(card).toContain('bottom: 100%')
    // 2027-01-02 user ruling: square corners — the frame no longer clips a
    // rounded rectangle (AI-card look); only the overflow clip remains.
    expect(card).toContain('.pm-html-card-body { overflow: hidden; }')
    expect(card).not.toContain('borderRadius: 10')
    expect(card).not.toMatch(/overflow: 'hidden',\s*\n\s*\}\}\s*\n\s*>/)
    // The flip (2026-10-09 occlusion report): when a clipping ancestor's top
    // edge leaves no headroom, the chrome moves INSIDE the card's top corners.
    expect(card).toContain('.pm-html-card-flip .pm-html-card-float { bottom: auto; top: 6px; }')
    expect(card).toContain('CHROME_FLIP_HEADROOM_PX')
    // The decision is re-measured while the chrome is up (review 2026-10-10
    // 中6): scrolling under a stationary pointer fires no mouseenter, so a
    // hover-time-only measurement goes stale the moment the wheel drifts the
    // card toward the scroller's top edge — the exact occlusion returning.
    // Capture phase, because scroll doesn't bubble and the scroller is an
    // ancestor; gated on chromeOn, because the listeners are hover-scoped.
    expect(card).toContain('measureChromeFlip()')
    // The capture listener now carries the perf bounds (full_20261011 M1-P1-1):
    // a TARGET gate (a page/panel scroller's events must not force layout) and
    // rAF coalescing (streaming auto-scroll fires per frame).
    expect(card).toContain('getRootNode()')
    expect(card).toContain('rootNode.addEventListener')
    expect(card).toContain("window.addEventListener('resize', measureChromeFlip)")
    expect(card).toMatch(/if \(!chromeOn\) return/)
    // The TARGET gate admits root or its ANCESTORS (the scroller is the
    // target; a descendant gate admitted ≈ the empty set and killed the live
    // re-measure — review_20261011 中5, the old regex pinned the bug).
    expect(card).toMatch(/t === root \|\| t\.contains\(root\)/)
    expect(card).not.toMatch(/root\.contains\(t\)/)
    // The listener rides the card's OWN ROOT NODE (document here, the panel's
    // ShadowRoot in the extension mirror): scroll events are non-composed and
    // never cross a shadow boundary — a window capture listener never sees
    // the panel transcript's scroller (review_20261011 中5, measured).
    expect(card).toMatch(/rootNode\.addEventListener\('scroll', onScroll, true\)/)
    expect(card).not.toMatch(/window\.addEventListener\('scroll'/)
    expect(card).toContain('requestAnimationFrame')
  })

  it('the invariant core teaches the ```html card convention, after Render Reference', () => {
    expect(prompt).toContain('## Visual HTML Aids')
    const visual = prompt.indexOf('parts.push(HTML_VISUAL_AIDS)')
    const render = prompt.indexOf('parts.push(RENDER_REFERENCE)')
    expect(visual).toBeGreaterThan(-1)
    expect(visual).toBeGreaterThan(render)
    // PLAN-ui-surface-webs: the ui-fence JSON section merged into this one —
    // plain HTML stays first-class, Web Components are optional additions.
    expect(prompt).toContain('Plain HTML works exactly as before')
    expect(prompt).toContain('prebuilt Web Components')
    expect(prompt).toContain('<pm-table')
    expect(prompt).not.toContain('Structured Result Cards (ui fence)')
    // Distilled Apple DESIGN.md style guide rides the same section: quiet
    // chrome, one accent, 400/600 weights, no gradients/shadows on chrome.
    expect(prompt).toContain('Card visual style')
    expect(prompt).toContain('Square corners everywhere')
    expect(prompt).toContain('no rounded-rectangle cards')
    expect(prompt).toContain('no thick left-border callout bars')
    expect(prompt).toContain('One accent')
    expect(prompt).toContain('No decorative gradients')
    expect(prompt).toContain('Never use emoji anywhere in the card')
    expect(prompt).toContain('injected CSS variables')
    expect(prompt).toContain('--pm-card-*')
  })

  it('streaming shows the generating placeholder, not partial code or a partial frame (desktop ⇄ panel)', () => {
    const ext = read('src/extension/ui/HtmlArtifactCard.tsx')
    for (const [name, src] of [
      ['desktop', card],
      ['extension', ext],
    ] as const) {
      expect(src, name).toContain('data-testid="html-card-streaming"')
      expect(src, name).toContain('if (streaming)')
      // The old live-preview throttle is gone with the partial iframe.
      expect(src, name).not.toContain('STREAM_PREVIEW_MIN_INTERVAL')
      expect(src, name).not.toContain('createTextThrottle')
      // 2027-01-02 Muse card report: the preview grows to full content height
      // with no 800px cap (which produced an inner scrollbar); only the
      // source-code tab keeps its own scroll viewport.
      expect(src, name).toContain('setBodyHeight(Math.max(CARD_MIN_HEIGHT, data.height))')
      expect(src, name).not.toContain('CARD_MAX_HEIGHT')
    }
    expect(card).toContain('t(\'htmlCard.streaming\')')
    expect(ext).toContain('生成中…')
  })

  it('open-in-browser / open-in-preview / export all persist the built document (not raw code)', () => {
    // 2027-01-02 user report: Web Components made all three outputs look
    // unstyled because the header actions persisted raw fence code — no
    // runtime, no CSP shell, no fragment wrapper. Every action must use `doc`.
    expect(card).not.toContain('persistHtmlCopy(code)')
    expect((card.match(/persistHtmlCopy\(doc\)/g) ?? []).length).toBeGreaterThanOrEqual(4)
  })

  it('every card document carries the prebuilt Web Components runtime', () => {
    expect(SHARED).toContain('runtime-source.generated')
    expect(SHARED).toContain('HTML_CARD_UI_RUNTIME_SCRIPT')
    expect(SHARED).toContain('UI_RUNTIME_SCRIPT')
    // Both fragment and full-document branches inject it (via injections).
    expect(SHARED).toContain('const injections = HTML_CARD_UI_RUNTIME_SCRIPT + HTML_CARD_MEASURE_SCRIPT')
    // Local workspace images inside pm-image need the sanctioned protocol —
    // still no network: only data: and local-file: on img-src.
    expect(SHARED).toContain('img-src data: local-file:')
  })
})
