/** Query planning shared by the raw-content and wiki knowledge search paths.
 *  SQLite FTS5 here uses the trigram tokenizer, which physically cannot index
 *  terms shorter than 3 characters (`AI`, `缓存`, `Go`). Short terms must be
 *  kept separate and matched with LIKE instead of being silently dropped. */

export interface FtsQueryPlan {
  escaped: string
  terms: string[]
  longTerms: string[]
  shortTerms: string[]
  ftsQuery: string | null
}

export function planKnowledgeFtsQuery(query: string): FtsQueryPlan {
  const escaped = query.replace(/[^\w\s一-鿿]/g, ' ').trim()
  const terms = escaped.split(/\s+/).filter(Boolean)
  const longTerms = terms.filter((t) => [...t].length >= 3)
  const shortTerms = terms.filter((t) => [...t].length < 3)
  const phrases: string[] = []
  for (const t of longTerms) {
    phrases.push(`"${t}"`)
    const chars = [...t]
    if (/[一-鿿]/.test(t) && chars.length > 4) phrases.push(`"${chars.slice(-4).join('')}"`)
  }
  return { escaped, terms, longTerms, shortTerms, ftsQuery: phrases.length > 0 ? phrases.join(' OR ') : null }
}

export function planWikiQueryTerms(query: string): { terms: string[]; ftsTerms: string[]; shortTerms: string[] } {
  const terms = query.trim().split(/\s+/).filter(Boolean)
  return {
    terms,
    ftsTerms: terms.filter((t) => [...t].length >= 3),
    shortTerms: terms.filter((t) => [...t].length < 3),
  }
}

export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, '\\$&')}%`
}

export function excerptAround(content: string, terms: string[], maxLen = 200): string {
  const lower = content.toLowerCase()
  let at = -1
  for (const t of terms) {
    const idx = lower.indexOf(t.toLowerCase())
    if (idx >= 0 && (at < 0 || idx < at)) at = idx
  }
  if (at < 0) return content.slice(0, maxLen)
  const start = Math.max(0, at - Math.floor(maxLen / 3))
  return content.slice(start, start + maxLen).trim()
}
