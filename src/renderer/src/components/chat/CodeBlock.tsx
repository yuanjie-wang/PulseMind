import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { CheckOutlined, CopyOutlined } from '@ant-design/icons'
import { CodeHighlight, resolveCodeLang } from '../common/CodeHighlight'
import { HtmlArtifactCard, isHtmlFenceLang } from './HtmlArtifactCard'
import { useThemeMode } from '../../theme/mode'
import { useTranslation } from '../../i18n/useTranslation'
import { ICON_BTN_CLASS, PRESS_CLASS } from '../common/press'
import { POP_ANIM } from './motion'
import { CODE_FONT, EASE, MOTION, RADIUS } from '../../theme/tokens'
import type { MermaidConfig } from 'mermaid'

// The diagram renderer, lazily: @ant-design/x's Mermaid module imports mermaid
// at its top level (~430 KB with js-yaml), and a static import here put that in
// the first-paint chunk for every conversation whether or not it contains a
// diagram. The deep path is the component module itself — the package ships no
// `exports` map, and going through the barrel (`import { Mermaid } from
// '@ant-design/x'`) is exactly what dragged mermaid in.
const LazyMermaid = React.lazy(() => import('@ant-design/x/es/mermaid/Mermaid'))

// Mermaid runs on its own theme, chosen in JS like Prism's tokens above (a mode
// flip must also re-render the diagram): without it the component initializes
// `theme: 'default'` forever, and in dark mode the x-markdown dark theme's
// `.x-markdown-dark p` (white, and it legitimately reaches the <p> inside the
// SVG's foreignObject labels — mermaid's own rules only style span/text) paints
// white text on the default theme's light #ECECFF nodes. Module constants so a
// re-render hands the component a stable config identity.
const MERMAID_CONFIG: Record<'light' | 'dark', MermaidConfig> = {
  light: { theme: 'default' },
  dark: { theme: 'dark' },
}

interface CodeBlockProps {
  children?: React.ReactNode
  block?: boolean
  lang?: string
  className?: string
  /** x-markdown's fence state ('loading' while the fence is unterminated).
   *  Two consumers: the html card live-previews the partial fragment, and
   *  the corner tools stay out of a fence that is still arriving. */
  streamStatus?: 'loading' | 'done'
  [key: string]: unknown
}

/** Flatten a code element's children into its source text. */
function childrenToText(children: React.ReactNode): string {
  if (typeof children === 'string') return children
  if (Array.isArray(children)) return children.map((c) => (typeof c === 'string' ? c : '')).join('')
  return ''
}

// ── The code card's corner tools (2026-12-07) ──
// A fence used to be a bare wash: no language label, no copy button — the code
// in an agent's answer could only be copied by selecting it (the selection
// toolbar) or by copying the whole message. The card now carries a small pill
// in its top-right corner: the fence's language and a copy button. It is hidden
// until the pointer is over the card (or keyboard focus is inside it), so a
// transcript full of fences keeps the calm it had — nothing is added to the
// resting look — while the affordance shows up exactly when it is wanted.
// Injected once per document like press.ts; a no-op under node.
const CODE_CARD_CLASS = 'pm-code-card'

const CODE_CARD_CSS = `
.${CODE_CARD_CLASS} { position: relative; }
.${CODE_CARD_CLASS}-tools {
  position: absolute; top: 6px; right: 6px;
  display: flex; align-items: center; gap: 2px;
  padding-left: 8px;
  background: var(--pm-elevated);
  border: 1px solid var(--pm-border-veil);
  border-radius: ${RADIUS.sm}px;
  box-shadow: var(--pm-shadow-chip);
  opacity: 0; pointer-events: none;
  transition: opacity ${MOTION.fast} ${EASE};
}
.${CODE_CARD_CLASS}:hover .${CODE_CARD_CLASS}-tools,
.${CODE_CARD_CLASS}:focus-within .${CODE_CARD_CLASS}-tools { opacity: 1; pointer-events: auto; }
@media (prefers-reduced-motion: reduce) {
  .${CODE_CARD_CLASS}-tools { transition: none; }
}
`

let codeCardInjected = false
if (typeof document !== 'undefined' && !codeCardInjected) {
  const el = document.createElement('style')
  el.textContent = CODE_CARD_CSS
  document.head.appendChild(el)
  codeCardInjected = true
}

function CopyCodeButton({ text }: { text: string }): React.ReactElement {
  const { t } = useTranslation()
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  const copy = useCallback(async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setCopied(false), 1500)
    } catch (err) {
      console.warn('[CodeBlock] Copy failed:', err)
    }
  }, [text])

  const label = copied ? t('codeBlock.copied') : t('codeBlock.copy')
  return (
    <button
      type="button"
      className={`${ICON_BTN_CLASS} ${PRESS_CLASS}`}
      data-pm-code-copy={copied ? 'copied' : ''}
      title={label}
      aria-label={label}
      onClick={() => void copy()}
      style={{
        width: 22,
        height: 22,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontSize: 12,
        color: copied ? 'var(--pm-success)' : 'var(--pm-text-secondary)',
      }}
    >
      {copied ? <CheckOutlined style={{ animation: POP_ANIM }} /> : <CopyOutlined />}
    </button>
  )
}

/** The fence's language as its info string names it (`ts`, `python`), without
 *  the attributes that may follow it. */
function langLabel(lang: string | undefined): string | null {
  const first = lang?.trim().split(/\s+/)[0]
  return first || null
}

/**
 * The positioning shell around a fence's body. It paints nothing itself: the
 * body (highlighter or plain code) owns the card's wash, padding and radius, so
 * the highlighted and the plain path look the same and neither double-washes.
 * No tools while the fence is still streaming — a half block is not a thing to
 * copy.
 */
function CodeCard({
  lang,
  text,
  streaming,
  children,
}: {
  lang: string | undefined
  text: string
  streaming: boolean
  children: React.ReactNode
}): React.ReactElement {
  const label = langLabel(lang)
  return (
    <div className={CODE_CARD_CLASS} data-pm-code-card="">
      {children}
      {!streaming && (
        <div className={`${CODE_CARD_CLASS}-tools`}>
          {label && (
            <span style={{ fontSize: 11, lineHeight: '14px', color: 'var(--pm-text-muted)', fontWeight: 500, userSelect: 'none' }}>
              {label}
            </span>
          )}
          <CopyCodeButton text={text} />
        </div>
      )}
    </div>
  )
}

/**
 * The `code` handler shared by every XMarkdown site in the chat. Block code
 * renders through the shared Prism highlighter (mermaid keeps its diagram
 * renderer, html keeps its artifact card), and every other fence — a language
 * the highlighter does not carry, or none at all — through a plain card with
 * the same shell; each sits in the code card. Inline code stays a plain
 * `<code>` (x-markdown's chip). */
export function CodeBlock({ children, block, lang, className, streamStatus }: CodeBlockProps): React.ReactNode {
  const mode = useThemeMode()
  const text = childrenToText(children)

  if (block && lang === 'mermaid') {
    const code = text.trim()
    if (code) {
      const sanitized = code.replace(/\[([^\]]*)\]/g, (_match, inner) => `[${inner.replace(/"/g, '“')}]`)
      // The fallback is the plain code element this block already returns for
      // an unknown language: mermaid itself paints the source before the SVG
      // is ready, so code-then-diagram is the shape the user sees either way.
      return (
        <Suspense fallback={<code className={className} style={{ fontFamily: CODE_FONT }}>{children}</code>}>
          <LazyMermaid config={MERMAID_CONFIG[mode]}>{sanitized}</LazyMermaid>
        </Suspense>
      )
    }
    console.warn('[Mermaid] empty content')
    return <code className={className} style={{ fontFamily: CODE_FONT }}>{children}</code>
  }

  // The html artifact card sits BEFORE the highlighter on purpose: a ```html
  // fence is a deliverable to preview, not code to read (the card carries its
  // own source tab). An empty fence still falls through to the plain code.
  if (block && lang && isHtmlFenceLang(lang)) {
    const code = text.trim()
    if (code) return <HtmlArtifactCard code={code} streaming={streamStatus === 'loading'} />
  }

  if (block) {
    const langId = lang ? resolveCodeLang(lang) : null
    const streaming = streamStatus === 'loading'
    if (langId) {
      return (
        <CodeCard lang={lang} text={text} streaming={streaming}>
          <CodeHighlight code={text} lang={langId} fontSize={14} />
        </CodeCard>
      )
    }
    // The same card look the highlighter's shell has, on the code element
    // itself: inline styles override x-markdown's theme rule for `pre code`
    // (16px padding, its own margin — which stacked with the `<pre>`'s — and
    // the UA's bare `monospace`).
    return (
      <CodeCard lang={lang} text={text} streaming={streaming}>
        <code
          className={className}
          style={{
            display: 'block',
            margin: 0,
            padding: 12,
            background: 'var(--pm-code-bg)',
            borderRadius: RADIUS.md,
            color: 'var(--pm-text-strong)',
            fontFamily: CODE_FONT,
            fontSize: 14,
            lineHeight: 1.6,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {children}
        </code>
      </CodeCard>
    )
  }

  return <code className={className} style={{ fontFamily: CODE_FONT }}>{children}</code>
}
