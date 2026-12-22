// ── Page text extraction and change diffing for the URL trigger ──
// Pure string work shared by the main-side poller and its tests. The goal is
// NOT a faithful rendering: it is a stable text fingerprint that ignores
// scripts, styles and markup, so a rewritten `<script>` bundle or a reshuffled
// attribute does not read as a content change, while a changed paragraph does.

/** The text is hashed and diffed, never shown whole — a hard cap keeps a
 *  multi-megabyte page from being hashed and diffed on the main thread. */
export const PAGE_TEXT_MAX_CHARS = 200_000
/** Sentences per side in the change summary (each clipped to DIFF_ITEM_MAX_CHARS). */
export const DIFF_MAX_ITEMS = 10
export const DIFF_ITEM_MAX_CHARS = 160

const BLOCK_TAG = /<\/?(?:p|div|br|li|tr|td|th|h[1-6]|section|article|header|footer|nav|table|thead|tbody|ul|ol|dl|blockquote|pre|hr|main|aside|figure|figcaption|title)\b[^>]*>/gi

function decodeEntities(text: string): string {
  const numeric = (m: string, hex: boolean, digits: string): string => {
    const code = parseInt(digits, hex ? 16 : 10)
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m
    try {
      return String.fromCodePoint(code)
    } catch {
      return m
    }
  }
  // `&amp;` last: decoding it first would turn `&amp;lt;` into `<`.
  return text
    .replace(/&#x([0-9a-f]+);/gi, (m, d) => numeric(m, true, d))
    .replace(/&#(\d+);/g, (m, d) => numeric(m, false, d))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

/** Visible text of an HTML document, one line per block, inner whitespace
 *  collapsed. A non-HTML body (plain text, a feed) comes back as-is, with the
 *  same whitespace normalization, so text/plain pages are watchable too. */
export function extractPageText(html: string): string {
  let s = html
  const body = s.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
  if (body) s = body[1]
  if (/<[a-z!/]/i.test(s)) {
    s = s
      .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<template\b[\s\S]*?<\/template>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
    s = s.replace(BLOCK_TAG, '\n')
    s = s.replace(/<[^>]+>/g, ' ')
    s = decodeEntities(s)
  }
  return s
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, PAGE_TEXT_MAX_CHARS)
}

/** Sentence-ish units: a newline or a sentence-ending punctuation is a seam.
 *  Fragments under two characters (bullets, stray punctuation) are noise. */
export function splitPageSentences(text: string): string[] {
  return text
    .split(/\n|(?<=[。！？!?；;])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
}

export interface PageTextDiff {
  /** In the new text, absent from the old — first DIFF_MAX_ITEMS, order kept. */
  added: string[]
  /** In the old text, gone from the new. */
  removed: string[]
}

/** Set-style diff of two page texts by sentence. Not a minimal edit script —
 *  the summary only has to tell the model WHAT changed. */
export function diffPageText(oldText: string, newText: string): PageTextDiff {
  const oldList = splitPageSentences(oldText)
  const newList = splitPageSentences(newText)
  const oldSet = new Set(oldList)
  const newSet = new Set(newList)
  const pick = (from: string[], notIn: Set<string>): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const item of from) {
      if (notIn.has(item) || seen.has(item)) continue
      seen.add(item)
      out.push(item.length > DIFF_ITEM_MAX_CHARS ? `${item.slice(0, DIFF_ITEM_MAX_CHARS)}…` : item)
      if (out.length >= DIFF_MAX_ITEMS) break
    }
    return out
  }
  return { added: pick(newList, oldSet), removed: pick(oldList, newSet) }
}

/** Markdown summary of one page change — the body of the run's event
 *  context. Says explicitly when the sentence diff found nothing (a rewrite
 *  that kept every sentence, e.g. pure reordering). */
export function summarizePageChange(url: string, changedAt: string, diff: PageTextDiff): string {
  const lines = [`监控的网页内容发生了变化：${url}`, `变化时间：${changedAt}`]
  if (diff.added.length === 0 && diff.removed.length === 0) {
    lines.push('逐句对比未发现新增或删除的句子（可能是顺序调整或小幅改写），如需确认请访问该网页查看。')
    return lines.join('\n')
  }
  if (diff.added.length > 0) {
    lines.push('新增内容：')
    for (const item of diff.added) lines.push(`- ${item}`)
  }
  if (diff.removed.length > 0) {
    lines.push('删除内容：')
    for (const item of diff.removed) lines.push(`- ${item}`)
  }
  return lines.join('\n')
}
