/**
 * Lazy KaTeX loader for `@ant-design/x-markdown/plugins/Latex`.
 *
 * The plugin statically imports `katex` (~270KB minified JS + CSS). Loading it
 * eagerly pulls KaTeX into the renderer's entry chunk on every window launch
 * even though most conversations contain no LaTeX math. We instead scan for
 * basic math delimiters (`$`, `\(`, `\[`) and dynamically import the plugin on
 * first need, caching the initialized extension array for the process lifetime.
 */
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import type { XMarkdownProps } from '@ant-design/x-markdown'

type MarkedConfig = NonNullable<XMarkdownProps['config']>
type LatexExtensions = MarkedConfig['extensions']

const LATEX_HINT_RE = /\$|\\\(|\\\[/

let cachedExtensions: LatexExtensions | null = null
let pendingLoad: Promise<LatexExtensions> | null = null
const listeners = new Set<() => void>()

export function hasLatexSyntax(text: string): boolean {
  return text.length > 0 && LATEX_HINT_RE.test(text)
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange)
  return () => {
    listeners.delete(onStoreChange)
  }
}

function getSnapshot(): LatexExtensions | null {
  return cachedExtensions
}

function loadLatexExtensions(): Promise<LatexExtensions> {
  if (cachedExtensions) return Promise.resolve(cachedExtensions)
  if (!pendingLoad) {
    pendingLoad = import('@ant-design/x-markdown/plugins/Latex')
      .then((mod) => {
        cachedExtensions = mod.default()
        for (const notify of listeners) notify()
        return cachedExtensions
      })
      .catch(() => {
        pendingLoad = null
        return undefined
      })
  }
  return pendingLoad
}

/** Return a stable XMarkdown `config` object. Without LaTeX syntax (or before
 *  the lazy chunk resolves), returns `base` unchanged (or `undefined` when no
 *  base options are needed) so XMarkdown memoization keeps a stable identity. */
export function useLatexConfig(text: string, base?: MarkedConfig): MarkedConfig | undefined {
  const needsLatex = hasLatexSyntax(text)
  const extensions = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  useEffect(() => {
    if (!needsLatex || extensions) return
    void loadLatexExtensions()
  }, [needsLatex, extensions])

  return useMemo(() => {
    if (!extensions) return base
    return base ? { ...base, extensions } : { extensions }
  }, [base, extensions])
}

/** Test-only reset helper. */
export function resetLazyLatexForTest(): void {
  cachedExtensions = null
  pendingLoad = null
  listeners.clear()
}
