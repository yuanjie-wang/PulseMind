// ── Quick-open fuzzy filter (P0-5) ──
// Pure logic for the project window's ⌘/Ctrl+P palette: relative path
// display + deterministic fuzzy ranking. No DOM/Node imports so the renderer
// and tests share the same single source.

export interface QuickOpenEntry {
  /** Absolute path as returned by findFiles. */
  path: string
  /** Workspace-relative display path (forward slashes). */
  relative: string
  score: number
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/')
}

export function relativePathOf(path: string, workspaceDir: string): string {
  const root = normalizeSlashes(workspaceDir).replace(/\/+$/, '')
  const target = normalizeSlashes(path)
  if (!root) return target.replace(/^\/+/, '')
  if (target === root) return ''
  return target.startsWith(root + '/') ? target.slice(root.length + 1) : target
}

/** Score a query against a display path; null means no match. Higher wins.
 *  Case-insensitive substring hits outrank subsequence matches, a hit in the
 *  basename outranks a hit in the directory prefix, and consecutive matched
 *  characters beat scattered ones. */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.trim().toLowerCase()
  if (!q) return 0
  const t = target.toLowerCase()
  const hit = t.indexOf(q)
  if (hit >= 0) {
    const base = t.lastIndexOf('/') + 1
    let score = 1000 - hit * 2
    if (hit >= base) score += 300
    if (t.endsWith(q)) score += 120
    score -= Math.min(80, Math.floor(target.length / 8))
    return Math.max(1, score)
  }
  let cursor = 0
  let prev = -2
  let streak = 0
  let score = 0
  for (let qi = 0; qi < q.length; qi++) {
    const ch = q[qi]
    const found = t.indexOf(ch, cursor)
    if (found < 0) return null
    if (found === prev + 1) {
      streak += 1
      score += 12 + streak * 3
    } else {
      streak = 1
      score += 5
    }
    if (found === 0 || t[found - 1] === '/' || t[found - 1] === '_' || t[found - 1] === '-' || t[found - 1] === '.') {
      score += 9
    }
    prev = found
    cursor = found + 1
  }
  // Subsequence matches stay strictly below substring matches (>= 1000).
  score -= Math.min(120, Math.floor(target.length / 2))
  return Math.max(1, Math.min(900, score + 120))
}

export function filterQuickOpen(files: readonly string[], query: string, workspaceDir: string, limit = 50): QuickOpenEntry[] {
  const entries: QuickOpenEntry[] = []
  for (const path of files) {
    const relative = relativePathOf(path, workspaceDir)
    if (!relative) continue
    const score = fuzzyScore(query, relative)
    if (score === null) continue
    entries.push({ path, relative, score })
  }
  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0
  })
  return entries.slice(0, Math.max(0, limit))
}
