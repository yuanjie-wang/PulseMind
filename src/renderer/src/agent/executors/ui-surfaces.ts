// ── UI surface builders (PLAN-ui-surfaces 第一刀) ──────────────────────
// Pure transforms from executor-shaped data to shared/ui-surface descriptors.
// DOM-free and i18n-free on purpose (labels arrive as params — the renderer
// sources are scanned for hardcoded CJK literals): node-vitest imports this
// directly for the validator/parser matrices.
//
// The descriptor rides `addToolResult`'s `ui` mirror (ToolUseBlock.ui) — see
// shared/ui-surface/types.ts for the ownership contract (never on the LLM
// wire, persisted in content_blocks, unpriced).

import { SURFACE_MAX_BYTES, SURFACE_MAX_CELL_CHARS, SURFACE_MAX_TABLE_ROWS, SURFACE_SCHEMA_VERSION, type SurfaceCell, type SurfaceColumn, type SurfaceDescriptor } from '../../../../shared/ui-surface/types'
import { validateSurfaceDescriptor } from '../../../../shared/ui-surface/validate'
import type { CodeGraphExploreGroup, CodeGraphExploreSymbol, CodeGraphGroup, CodeGraphModule } from '../../../../shared/types/code-graph'

/** Minimum rows a fitted table keeps while shrinking under the byte cap —
 *  below this the card reads as noise; the dropped-count callout plus the
 *  full text result remain the honest channel. */
const MIN_FITTED_ROWS = 10

export interface ParsedSearchLine {
  file: string
  line: number
  snippet: string
}

/** Parse one rg --no-heading line: `path:line:text` (context rows use
 *  `path-start-end:text`). The path MAY contain colons, and so may the
 *  snippet (URLs, `path:line` references, times) — the real-world rows that
 *  broke the naive `lastIndexOf(':')` split (conv_20261229225609 实测 6/12
 *  丢行). Walk candidate separators from the RIGHT: the true boundary is the
 *  last colon whose preceding token is purely numeric (`12` or `10-12`);
 *  everything before it is the path, everything after the snippet. Returns
 *  null for shapes with no line token (bare paths from files_with_matches,
 *  `path:count` rows) — callers gate on output mode anyway, this is the
 *  fail-soft backstop. */
export function parseSearchLine(raw: string): ParsedSearchLine | null {
  let scanEnd = raw.length
  for (;;) {
    if (scanEnd <= 0) return null
    const lineIdx = raw.lastIndexOf(':', scanEnd - 1)
    if (lineIdx <= 0) return null
    const pathEnd = raw.lastIndexOf(':', lineIdx - 1)
    if (pathEnd < 0) return null
    const lineToken = raw.slice(pathEnd + 1, lineIdx)
    const m = /^(\d+)(?:-\d+)?$/.exec(lineToken)
    if (!m) {
      // The token before this colon isn't a line number — the snippet itself
      // contains a colon; walk left and retry.
      scanEnd = lineIdx
      continue
    }
    const file = raw.slice(0, pathEnd)
    if (!file) return null
    return { file, line: Number(m[1]), snippet: raw.slice(lineIdx + 1) }
  }
}

export function parseSearchLines(lines: string[]): ParsedSearchLine[] {
  const hits: ParsedSearchLine[] = []
  for (const raw of lines) {
    const hit = parseSearchLine(raw)
    if (hit) hits.push(hit)
  }
  return hits
}

const clipCell = (v: string): string => (v.length > SURFACE_MAX_CELL_CHARS ? v.slice(0, SURFACE_MAX_CELL_CHARS - 1) + '…' : v)

export interface SearchSurfaceInput {
  toolUseId: string
  query: string
  /** rg content-mode rows (`path:line:text`). */
  lines: string[]
  /** Locale-composed note for truncation / dropped rows (executor composes it
   *  via tCurrent — this module stays i18n-free). */
  note?: string
  labels: { file: string; line: string; snippet: string }
}

export interface SearchSurfaceResult {
  descriptor: SurfaceDescriptor
  shownRows: number
  droppedRows: number
}

/** Build the search-results surface: one table (path/line/snippet) + optional
 *  callout. Rows shrink under the descriptor byte cap (dropped rows surface
 *  through the callout — the plain text result always carries everything). */
export function buildSearchSurface(input: SearchSurfaceInput): SearchSurfaceResult | null {
  const hits = parseSearchLines(input.lines)
  if (hits.length === 0) return null

  const clip = (v: number) => (Number.isFinite(v) ? v : 0)
  const allRows = hits.map((h) => [clipCell(h.file), clip(h.line) as number, clipCell(h.snippet)])
  let rows = allRows
  const makeDescriptor = (currentRows: typeof rows): SurfaceDescriptor => {
    const blocks: SurfaceDescriptor['blocks'] = [
      {
        type: 'table',
        columns: [
          { key: 'file', label: input.labels.file, kind: 'path' },
          { key: 'line', label: input.labels.line, kind: 'line' },
          { key: 'snippet', label: input.labels.snippet, kind: 'mono' },
        ],
        rows: currentRows,
        ...(input.query && input.query.length <= 200 ? { highlight: input.query } : {}),
        selectable: true,
        filterable: true,
      },
    ]
    const note = input.note
    if (note) blocks.push({ type: 'callout', tone: 'info', text: clipCell(note) })
    return {
      version: SURFACE_SCHEMA_VERSION,
      surfaceId: `search-${input.toolUseId}`,
      blocks,
    }
  }

  rows = allRows.slice()
  // Byte-cap fit: shrink by 20% steps down to MIN_FITTED_ROWS; the validator
  // is the final authority — a still-oversized descriptor means the caller
  // ships no card (fail-soft back to the plain output view).
  let droppedRows = 0
  while (rows.length > MIN_FITTED_ROWS && JSON.stringify(makeDescriptor(rows)).length > SURFACE_MAX_BYTES) {
    const nextLen = Math.max(MIN_FITTED_ROWS, Math.floor(rows.length * 0.8))
    droppedRows += rows.length - nextLen
    rows = allRows.slice(0, nextLen)
  }

  const descriptor = makeDescriptor(rows)
  if (droppedRows > 0) {
    // The fit loop dropped rows — enrich the callout so the card says so.
    const existing = descriptor.blocks.find((b) => b.type === 'callout')
    const extra = `… +${droppedRows}`
    if (existing && existing.type === 'callout') existing.text = `${existing.text}\n${extra}`
    else descriptor.blocks.push({ type: 'callout', tone: 'info', text: extra })
  }
  const validation = validateSurfaceDescriptor(descriptor)
  if (!validation.ok) return null
  return { descriptor: validation.descriptor, shownRows: rows.length, droppedRows }
}

// ── code_index results surface (2026-12-31 第二刀) ──────────────────────

export interface GraphSurfaceRow {
  name: string
  kind: string
  containerName: string | null
  path: string
  line: number
  relation: string
  /** 解析到的目标声明 `path:line`（第四刀）；null = 名字级未解析 */
  target?: string | null
}

export interface GraphSurfaceInput {
  toolUseId: string
  action: string
  symbol: string
  rows: GraphSurfaceRow[]
  note?: string
  labels: { symbol: string; kind: string; relation: string; file: string; line: string; target: string }
}

/** Build the code_index surface: one table (symbol/kind/relation/file/line).
 *  Same byte-cap fit as search — dropped rows ride the callout, the plain
 *  text result stays the honest channel. */
export function buildGraphSurface(input: GraphSurfaceInput): SearchSurfaceResult | null {
  if (input.rows.length === 0) return null

  const clip = (v: number) => (Number.isFinite(v) ? v : 0)
  const allRows = input.rows.map((r) => [
    clipCell(r.containerName ? `${r.name} · ${r.containerName}` : r.name),
    clipCell(r.kind),
    clipCell(r.relation),
    clipCell(r.path),
    clip(r.line) as number,
    clipCell(r.target ?? ''),
  ])
  const makeDescriptor = (currentRows: typeof rows): SurfaceDescriptor => ({
    version: SURFACE_SCHEMA_VERSION,
    surfaceId: `code-graph-${input.toolUseId}`,
    blocks: [
      {
        type: 'table',
        columns: [
          { key: 'symbol', label: input.labels.symbol, kind: 'text' },
          { key: 'kind', label: input.labels.kind, kind: 'text' },
          { key: 'relation', label: input.labels.relation, kind: 'text' },
          { key: 'file', label: input.labels.file, kind: 'path' },
          { key: 'line', label: input.labels.line, kind: 'line' },
          { key: 'target', label: input.labels.target, kind: 'text' },
        ],
        rows: currentRows,
        ...(input.symbol.length <= 200 ? { highlight: input.symbol } : {}),
        selectable: true,
        filterable: true,
      },
      ...(input.note ? [{ type: 'callout' as const, tone: 'info' as const, text: clipCell(input.note) }] : []),
    ],
  })

  let rows = allRows.slice()
  let droppedRows = 0
  while (rows.length > MIN_FITTED_ROWS && JSON.stringify(makeDescriptor(rows)).length > SURFACE_MAX_BYTES) {
    const nextLen = Math.max(MIN_FITTED_ROWS, Math.floor(rows.length * 0.8))
    droppedRows += rows.length - nextLen
    rows = allRows.slice(0, nextLen)
  }

  const descriptor = makeDescriptor(rows)
  if (droppedRows > 0) {
    const existing = descriptor.blocks.find((b) => b.type === 'callout')
    const extra = `… +${droppedRows}`
    if (existing && existing.type === 'callout') existing.text = `${existing.text}\n${extra}`
    else descriptor.blocks.push({ type: 'callout', tone: 'info', text: extra })
  }
  const validation = validateSurfaceDescriptor(descriptor)
  if (!validation.ok) return null
  return { descriptor: validation.descriptor, shownRows: rows.length, droppedRows }
}


// ── code_index 其余可表格分支（2027-01-02：group_by / explore 摘要 / modules）──
// 同样的字节帽收缩与 validator 兜底；每一张表仍只是工具文本结果的视觉镜像，
// 完整数据留在纯文本里。

const finiteNumber = (v: number): number => (Number.isFinite(v) ? v : 0)

interface TableSurfaceSpec {
  surfaceId: string
  columns: SurfaceColumn[]
  allRows: SurfaceCell[][]
  highlight?: string
  note?: string
}

function buildTableSurface(spec: TableSurfaceSpec): SearchSurfaceResult | null {
  if (spec.allRows.length === 0) return null
  const cappedRows = spec.allRows.slice(0, SURFACE_MAX_TABLE_ROWS)
  let droppedRows = spec.allRows.length - cappedRows.length
  let rows = cappedRows.slice()
  const makeDescriptor = (currentRows: SurfaceCell[][]): SurfaceDescriptor => {
    const blocks: SurfaceDescriptor['blocks'] = [
      {
        type: 'table',
        columns: spec.columns,
        rows: currentRows,
        ...(spec.highlight && spec.highlight.length <= 200 ? { highlight: spec.highlight } : {}),
        selectable: true,
        filterable: true,
      },
    ]
    if (spec.note) blocks.push({ type: 'callout', tone: 'info', text: clipCell(spec.note) })
    return {
      version: SURFACE_SCHEMA_VERSION,
      surfaceId: spec.surfaceId,
      blocks,
    }
  }
  const overCap = (candidate: SurfaceCell[][]): boolean =>
    JSON.stringify(makeDescriptor(candidate)).length > SURFACE_MAX_BYTES
  while (rows.length > MIN_FITTED_ROWS && overCap(rows)) {
    const nextLen = Math.max(MIN_FITTED_ROWS, Math.floor(rows.length * 0.8))
    droppedRows += rows.length - nextLen
    rows = cappedRows.slice(0, nextLen)
  }
  // Worst-case wide cells can still exceed the byte cap at the 10-row floor;
  // keep shrinking to one row instead of letting validation drop the card.
  while (rows.length > 1 && overCap(rows)) {
    const nextLen = Math.max(1, Math.floor(rows.length * 0.8))
    droppedRows += rows.length - nextLen
    rows = cappedRows.slice(0, nextLen)
  }
  const descriptor = makeDescriptor(rows)
  if (droppedRows > 0) {
    const existing = descriptor.blocks.find((b) => b.type === 'callout')
    const extra = `… +${droppedRows}`
    if (existing && existing.type === 'callout') existing.text = `${existing.text}\n${extra}`
    else descriptor.blocks.push({ type: 'callout', tone: 'info', text: extra })
  }
  const validation = validateSurfaceDescriptor(descriptor)
  if (!validation.ok) return null
  return { descriptor: validation.descriptor, shownRows: rows.length, droppedRows }
}

export interface GraphGroupsSurfaceInput {
  toolUseId: string
  symbol: string
  rows: CodeGraphGroup[]
  note?: string
  labels: { group: string; count: string; files: string; unresolved: string; sample: string }
}

/** Aggregated graph view (`group_by`): one row per bucket. */
export function buildGraphGroupsSurface(input: GraphGroupsSurfaceInput): SearchSurfaceResult | null {
  const allRows: SurfaceCell[][] = input.rows.map((r) => [
    clipCell(r.key),
    finiteNumber(r.count),
    finiteNumber(r.files),
    finiteNumber(r.unresolved),
    clipCell(r.sample),
  ])
  return buildTableSurface({
    surfaceId: `code-graph-groups-${input.toolUseId}`,
    columns: [
      { key: 'group', label: input.labels.group, kind: 'mono' },
      { key: 'count', label: input.labels.count, kind: 'line' },
      { key: 'files', label: input.labels.files, kind: 'line' },
      { key: 'unresolved', label: input.labels.unresolved, kind: 'line' },
      { key: 'sample', label: input.labels.sample, kind: 'mono' },
    ],
    allRows,
    highlight: input.symbol,
    note: input.note,
  })
}

export interface ExploreSummarySurfaceInput {
  toolUseId: string
  symbol: string
  groups?: CodeGraphExploreGroup[]
  symbols?: CodeGraphExploreSymbol[]
  note?: string
  labels: {
    query: string
    symbol: string
    kind: string
    file: string
    line: string
    signature: string
    noMatch: string
  }
}

/** `explore` summary output (`include_source=false`) and the per-name candidate
 *  groups of a multi-symbol query. Default source-block output stays text/code. */
export function buildExploreSummarySurface(input: ExploreSummarySurfaceInput): SearchSurfaceResult | null {
  const groups = input.groups ?? []
  const symbols = input.symbols ?? []
  if (groups.length === 0 && symbols.length === 0) return null
  const hasGroups = groups.length > 0
  const columns: SurfaceColumn[] = [
    ...(hasGroups ? [{ key: 'query', label: input.labels.query, kind: 'text' as const }] : []),
    { key: 'symbol', label: input.labels.symbol, kind: 'text' },
    { key: 'kind', label: input.labels.kind, kind: 'text' },
    { key: 'file', label: input.labels.file, kind: 'path' },
    { key: 'line', label: input.labels.line, kind: 'line' },
    { key: 'signature', label: input.labels.signature, kind: 'mono' },
  ]
  const symbolCells = (s: CodeGraphExploreSymbol): SurfaceCell[] => [
    clipCell(s.containerName ? `${s.name} · ${s.containerName}` : s.name),
    clipCell(s.kind),
    clipCell(s.path),
    finiteNumber(s.line),
    clipCell(s.signature ?? ''),
  ]
  const allRows: SurfaceCell[][] = []
  if (hasGroups) {
    for (const g of groups) {
      const query = clipCell(g.query)
      if (g.candidates.length === 0) {
        allRows.push([query, clipCell(input.labels.noMatch), '', '', '', ''])
      } else {
        for (const s of g.candidates) allRows.push([query, ...symbolCells(s)])
      }
    }
  } else {
    for (const s of symbols) allRows.push(symbolCells(s))
  }
  return buildTableSurface({
    surfaceId: `code-explore-${input.toolUseId}`,
    columns,
    allRows,
    highlight: input.symbol,
    note: input.note,
  })
}

export interface ModulesSurfaceInput {
  toolUseId: string
  modules: CodeGraphModule[]
  note?: string
  labels: { module: string; kind: string; manifest: string; artifact: string; dependsOn: string }
}

/** `modules` action: Maven/Gradle module inventory + internal dependencies. */
export function buildModulesSurface(input: ModulesSurfaceInput): SearchSurfaceResult | null {
  const allRows: SurfaceCell[][] = input.modules.map((m) => [
    clipCell(m.key),
    clipCell(m.kind),
    clipCell(m.manifest),
    clipCell(m.artifactId ?? ''),
    clipCell(m.dependsOn.join(', ')),
  ])
  return buildTableSurface({
    surfaceId: `code-modules-${input.toolUseId}`,
    columns: [
      { key: 'module', label: input.labels.module, kind: 'mono' },
      { key: 'kind', label: input.labels.kind, kind: 'text' },
      { key: 'manifest', label: input.labels.manifest, kind: 'mono' },
      { key: 'artifact', label: input.labels.artifact, kind: 'text' },
      { key: 'dependsOn', label: input.labels.dependsOn, kind: 'text' },
    ],
    allRows,
    note: input.note,
  })
}
