// ── Surface card pure model (PLAN-ui-surfaces 第一刀) ──────────────────
// Filter/sort/selection/preview-target derivation for the transcript surface
// card. DOM-free and React-free on purpose — node-vitest prices this file in
// coverage (components/** are excluded, pure helpers are not), mirroring the
// chat/deliverables.ts idiom.

import type { SurfaceBlock, SurfaceDescriptor, SurfaceTableBlock, SurfaceCell } from '../../../../../shared/ui-surface/types'

/** One table in the card, with its STABLE TREE-PATH key (`b0`, `b1.t0.1`, …).
 *  v2 组合层放开多 table 后，选中状态按这个 key 分别记账（composite key
 *  `${key}:${rowIndex}`），回传动作合并所有表的选中行。The key scheme here
 *  and in the renderer's recursion MUST stay identical — both derive from the
 *  same descriptor shape, so they do. */
export interface SurfaceTableEntry {
  key: string
  table: SurfaceTableBlock
}

export function collectTables(descriptor: SurfaceDescriptor): SurfaceTableEntry[] {
  const out: SurfaceTableEntry[] = []
  const walk = (blocks: SurfaceBlock[], prefix: string): void => {
    blocks.forEach((block, i) => {
      const key = `${prefix}${i}`
      if (block.type === 'table') out.push({ key, table: block })
      else if (block.type === 'tabs') block.tabs.forEach((tab, ti) => walk(tab.children, `${key}.t${ti}.`))
      else if (block.type === 'section' || block.type === 'stack' || block.type === 'grid') walk(block.children, `${key}.`)
    })
  }
  walk(descriptor.blocks, '')
  return out
}

/** The selection's path/line refs across ALL tables of the card, table order
 *  then ascending row (v2: multiple tables each keep their own selection). */
export function collectSelectionRefs(
  tables: SurfaceTableEntry[],
  selected: ReadonlySet<string>,
): SurfaceRowTarget[] {
  const refs: SurfaceRowTarget[] = []
  for (const { key, table } of tables) {
    const rows: Set<number> = new Set()
    for (const entry of selected) {
      if (entry.startsWith(`${key}:`)) rows.add(Number(entry.slice(key.length + 1)))
    }
    refs.push(...selectionRefs(table, rows))
  }
  return refs
}

export function findActionIds(descriptor: SurfaceDescriptor): string[] {
  const ids: string[] = []
  for (const block of descriptor.blocks) {
    if (block.type === 'actions') {
      for (const action of block.actions) ids.push(action.id)
    }
  }
  return ids
}

export interface SurfaceRowTarget {
  path: string
  line: number | null
}

/** A row is preview-clickable when the table declares a `path` column and the
 *  row's path cell is a non-empty string; an optional `line` column refines
 *  the reveal target. */
export function previewTargetOfRow(table: SurfaceTableBlock, rowIndex: number): SurfaceRowTarget | null {
  const pathCol = table.columns.findIndex((c) => c.kind === 'path')
  if (pathCol === -1) return null
  const row = table.rows[rowIndex]
  const pathCell = row?.[pathCol]
  if (typeof pathCell !== 'string' || pathCell.trim() === '') return null
  const lineCol = table.columns.findIndex((c) => c.kind === 'line')
  let line: number | null = null
  if (lineCol !== -1) {
    const lineCell = row?.[lineCol]
    if (typeof lineCell === 'number' && Number.isFinite(lineCell)) line = lineCell
    else if (typeof lineCell === 'string' && /^\d+$/.test(lineCell.trim())) line = Number(lineCell.trim())
  }
  return { path: pathCell, line }
}

/** Case-insensitive substring filter over every cell of the row. Empty query
 *  matches everything. Returns the KEPT row indices (original order). */
export function filterTableRowIndices(table: SurfaceTableBlock, query: string): number[] {
  const q = query.trim().toLowerCase()
  const kept: number[] = []
  for (let i = 0; i < table.rows.length; i++) {
    if (!q) {
      kept.push(i)
      continue
    }
    const row = table.rows[i]
    const hit = row.some((cell) => String(cell).toLowerCase().includes(q))
    if (hit) kept.push(i)
  }
  return kept
}

/** Stable sort of the given row indices by one column. Cells compare as
 *  numbers when both are numeric, else localeCompare on their string form;
 *  ties keep the incoming order (Array.prototype.sort is stable in modern
 *  engines, and the indices arrive in original row order). */
export function sortTableRowIndices(table: SurfaceTableBlock, indices: number[], column: number, dir: 1 | -1): number[] {
  return indices.slice().sort((a, b) => {
    const ca = table.rows[a]?.[column]
    const cb = table.rows[b]?.[column]
    if (typeof ca === 'number' && typeof cb === 'number') return (ca - cb) * dir
    const sa = String(ca ?? '')
    const sb = String(cb ?? '')
    const na = Number(sa)
    const nb = Number(sb)
    if (Number.isFinite(na) && Number.isFinite(nb) && sa.trim() !== '' && sb.trim() !== '') return (na - nb) * dir
    return sa.localeCompare(sb) * dir
  })
}

/** Split a cell string into literal/segment pairs around the highlight query —
 *  the renderer wraps the hit segments; no regex so user queries stay literal. */
export function splitHighlight(text: string, query: string | undefined): Array<{ text: string; hit: boolean }> {
  if (!query) return [{ text, hit: false }]
  const lower = text.toLowerCase()
  const q = query.toLowerCase()
  if (!q) return [{ text, hit: false }]
  const segments: Array<{ text: string; hit: boolean }> = []
  let from = 0
  for (;;) {
    const idx = lower.indexOf(q, from)
    if (idx === -1) {
      segments.push({ text: text.slice(from), hit: false })
      return segments
    }
    if (idx > from) segments.push({ text: text.slice(from, idx), hit: false })
    segments.push({ text: text.slice(idx, idx + q.length), hit: true })
    from = idx + q.length
  }
}

/** The selection's path/line refs for the ask_about_selection payload —
 *  ascending row order regardless of click order. */
export function selectionRefs(table: SurfaceTableBlock, selected: ReadonlySet<number>): SurfaceRowTarget[] {
  const pathCol = table.columns.findIndex((c) => c.kind === 'path')
  if (pathCol === -1) return []
  const lineCol = table.columns.findIndex((c) => c.kind === 'line')
  const refs: SurfaceRowTarget[] = []
  for (const idx of Array.from(selected).sort((a, b) => a - b)) {
    const row = table.rows[idx]
    const pathCell = row?.[pathCol]
    if (typeof pathCell !== 'string' || pathCell.trim() === '') continue
    let line: number | null = null
    if (lineCol !== -1) {
      const lineCell = row?.[lineCol]
      if (typeof lineCell === 'number' && Number.isFinite(lineCell)) line = lineCell
      else if (typeof lineCell === 'string' && /^\d+$/.test(lineCell.trim())) line = Number(lineCell.trim())
    }
    refs.push({ path: pathCell, line })
  }
  return refs
}

/** Compact one-line-per-ref text for the structured user turn — the card
 *  composes the sentence around it via i18n; this stays locale-free. */
export function formatSelectionRefLines(refs: SurfaceRowTarget[], maxRefs = 8): string {
  const shown = refs.slice(0, maxRefs)
  const lines = shown.map((r) => `- ${r.path}${r.line != null ? `:${r.line}` : ''}`)
  if (refs.length > shown.length) lines.push(`- … (+${refs.length - shown.length})`)
  return lines.join('\n')
}

export const cellText = (cell: SurfaceCell): string => String(cell)
