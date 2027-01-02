// ── UI surface 第一刀：共享目录/校验/搜索构建器/mirror 折叠/定价豁免 ──
// Pure-logic coverage: the validator matrix, the rg line parser (Windows paths,
// context rows, non-content shapes), the byte-cap fit, the mirror's ui fold,
// and the pricing exemption that keeps descriptors out of the context bill.

import { describe, expect, it } from 'vitest'
import {
  SURFACE_MAX_BYTES,
  SURFACE_MAX_CELL_CHARS,
  SURFACE_MAX_TABLE_ROWS,
  SURFACE_SCHEMA_VERSION,
  type SurfaceDescriptor,
} from '../src/shared/ui-surface/types'
import { isSurfaceDescriptor, validateSurfaceDescriptor } from '../src/shared/ui-surface/validate'
import {
  buildExploreSummarySurface,
  buildGraphGroupsSurface,
  buildModulesSurface,
  buildSearchSurface,
  parseSearchLine,
  parseSearchLines,
} from '../src/renderer/src/agent/executors/ui-surfaces'
import { applySessionEvent, freshSessionState } from '../src/shared/agent-session/mirror'
import { estimateMessagesTokens } from '../src/renderer/src/agent/engine/context-estimate'
import type { AgentMessage, ContentBlock, ToolUseBlock } from '../src/renderer/src/types/agent'

const NOW = '2026-12-29T10:00:00.000Z'

const searchDescriptor = (over?: Partial<SurfaceDescriptor>): SurfaceDescriptor => ({
  version: SURFACE_SCHEMA_VERSION,
  surfaceId: 'search-u1',
  title: '搜索结果',
  blocks: [
    {
      type: 'table',
      columns: [
        { key: 'file', label: '文件', kind: 'path' },
        { key: 'line', label: '行', kind: 'line' },
        { key: 'snippet', label: '片段', kind: 'mono' },
      ],
      rows: [
        ['src/a.ts', 12, 'export function applyToolResultBudget('],
        ['src/b.ts', 3, 'const budget = 100'],
      ],
      highlight: 'budget',
      selectable: true,
      filterable: true,
    },
  ],
  ...over,
})

describe('validateSurfaceDescriptor', () => {
  it('accepts a well-formed descriptor', () => {
    const r = validateSurfaceDescriptor(searchDescriptor())
    expect(r.ok).toBe(true)
  })

  it('rejects non-objects, wrong versions and missing surfaceId', () => {
    expect(validateSurfaceDescriptor(null).ok).toBe(false)
    expect(validateSurfaceDescriptor([]).ok).toBe(false)
    expect(validateSurfaceDescriptor({ ...searchDescriptor(), version: 2 }).ok).toBe(false)
    expect(validateSurfaceDescriptor({ ...searchDescriptor(), surfaceId: '' }).ok).toBe(false)
    expect(validateSurfaceDescriptor({ ...searchDescriptor(), surfaceId: 'x'.repeat(129) }).ok).toBe(false)
    expect(validateSurfaceDescriptor({ ...searchDescriptor(), title: 'x'.repeat(201) }).ok).toBe(false)
  })

  it('rejects unknown block types and names the allowed set', () => {
    const bad = searchDescriptor({ blocks: [{ type: 'chart', data: [] } as never] })
    const r = validateSurfaceDescriptor(bad)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('table, stat, callout, actions')
  })

  it('rejects bad column kinds and row/column mismatches', () => {
    const badKind = searchDescriptor()
    const table = badKind.blocks[0] as Extract<SurfaceDescriptor['blocks'][number], { type: 'table' }>
    table.columns = [{ key: 'a', kind: 'emoji' as never }]
    expect(validateSurfaceDescriptor(badKind).ok).toBe(false)

    const mismatch = searchDescriptor()
    const t2 = mismatch.blocks[0] as Extract<SurfaceDescriptor['blocks'][number], { type: 'table' }>
    t2.rows = [['only-one-cell']]
    const r2 = validateSurfaceDescriptor(mismatch)
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.reason).toContain('exactly 3 cells')
  })

  it('accepts multiple tables (v2 放开：每表各自记账选中，tabs 分视图是合法形态)', () => {
    const secondTable = searchDescriptor()
    secondTable.blocks.push(searchDescriptor().blocks[0])
    expect(validateSurfaceDescriptor(secondTable).ok).toBe(true)

    const longCell = searchDescriptor()
    const t3 = longCell.blocks[0] as Extract<SurfaceDescriptor['blocks'][number], { type: 'table' }>
    t3.rows = [['a'.repeat(SURFACE_MAX_CELL_CHARS + 1), 1, 'x']]
    expect(validateSurfaceDescriptor(longCell).ok).toBe(false)

    const longCallout = searchDescriptor({ blocks: [{ type: 'callout', tone: 'info', text: 'x'.repeat(3000) }] })
    expect(validateSurfaceDescriptor(longCallout).ok).toBe(false)
  })

  it('rejects over-cap descriptors and empty blocks', () => {
    expect(validateSurfaceDescriptor(searchDescriptor({ blocks: [] })).ok).toBe(false)

    const fatRow = ['f'.repeat(400), 1, 's'.repeat(400)]
    const big = searchDescriptor()
    const t4 = big.blocks[0] as Extract<SurfaceDescriptor['blocks'][number], { type: 'table' }>
    t4.rows = Array.from({ length: SURFACE_MAX_TABLE_ROWS }, () => fatRow)
    expect(JSON.stringify(big).length).toBeGreaterThan(SURFACE_MAX_BYTES)
    const r = validateSurfaceDescriptor(big)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('byte cap')
  })

  it('rejects unknown action ids (closed whitelist)', () => {
    const bad = searchDescriptor({
      blocks: [{ type: 'actions', actions: [{ id: 'delete_everything' as never }] }],
    })
    expect(validateSurfaceDescriptor(bad).ok).toBe(false)
    expect(isSurfaceDescriptor(bad)).toBe(false)
    expect(isSurfaceDescriptor(searchDescriptor())).toBe(true)
  })
})

describe('parseSearchLine', () => {
  it('parses plain rg content rows', () => {
    expect(parseSearchLine('src/a.ts:12:const x = applyToolResultBudget(')).toEqual({
      file: 'src/a.ts', line: 12, snippet: 'const x = applyToolResultBudget(',
    })
  })

  it('keeps Windows drive-letter paths intact (split from the end)', () => {
    expect(parseSearchLine('C:\\repo\\src\\a.ts:12:x = 1')).toEqual({
      file: 'C:\\repo\\src\\a.ts', line: 12, snippet: 'x = 1',
    })
  })

  it('parses context rows (path-start-end:text) to their first line', () => {
    expect(parseSearchLine('src/a.ts:10-12:ctx line')).toEqual({
      file: 'src/a.ts', line: 10, snippet: 'ctx line',
    })
  })

  it('keeps colon-bearing snippets intact (the conv_20261229225609 miss)', () => {
    // The naive lastIndexOf split dropped every row whose SNIPPET contained a
    // colon — URLs, `path:line` references, `key: value` maps. The boundary is
    // the last colon whose preceding token is purely numeric; walk left.
    expect(parseSearchLine('src/a.ts:12:see http://example.com:8080 and p:1 refs')).toEqual({
      file: 'src/a.ts', line: 12, snippet: 'see http://example.com:8080 and p:1 refs',
    })
    expect(parseSearchLine('src/a.ts:12:map: { a: 1 }')).toEqual({
      file: 'src/a.ts', line: 12, snippet: 'map: { a: 1 }',
    })
    expect(parseSearchLine('/ws/AGENTS.md:73:- 规划：范围四问 user 裁定 / 首卡接 search')).toEqual({
      file: '/ws/AGENTS.md', line: 73, snippet: '- 规划：范围四问 user 裁定 / 首卡接 search',
    })
    // A path containing a colon+digits still resolves (token walk stops at the
    // FIRST numeric run from the right — which is the line number).
    expect(parseSearchLine('weird:2024:12:text')).toEqual({
      file: 'weird:2024', line: 12, snippet: 'text',
    })
    // A snippet ending in `word:45` does not eat the real line token.
    expect(parseSearchLine('src/a.ts:12:ratio:45')).toEqual({
      file: 'src/a.ts', line: 12, snippet: 'ratio:45',
    })
  })

  it('returns null for shapes without a numeric line token', () => {
    expect(parseSearchLine('src/a.ts')).toBeNull()                 // files_with_matches
    expect(parseSearchLine('src/a.ts:3')).toBeNull()               // count mode
    expect(parseSearchLine('src/a.ts:abc:text')).toBeNull()        // garbage token
  })

  it('parses a whole batch, skipping unparseable rows', () => {
    const hits = parseSearchLines(['src/a.ts:1:x', 'weird', 'src/b.ts:2:y'])
    expect(hits).toEqual([
      { file: 'src/a.ts', line: 1, snippet: 'x' },
      { file: 'src/b.ts', line: 2, snippet: 'y' },
    ])
  })
})

describe('buildSearchSurface', () => {
  const labels = { file: '文件', line: '行', snippet: '片段' }

  it('builds a valid selectable table with path/line/mono columns and highlight', () => {
    const r = buildSearchSurface({
      toolUseId: 'u1',
      query: 'budget',
      lines: ['src/a.ts:12:const budget = 1', 'src/b.ts:3:applyToolResultBudget(content)'],
      labels,
    })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBe(2)
    expect(r.droppedRows).toBe(0)
    const table = r.descriptor.blocks[0]
    expect(table.type).toBe('table')
    if (table.type !== 'table') return
    expect(table.columns.map((c) => c.kind)).toEqual(['path', 'line', 'mono'])
    expect(table.selectable).toBe(true)
    expect(table.highlight).toBe('budget')
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })

  it('returns null when no row parses (files_with_matches passthrough)', () => {
    expect(buildSearchSurface({ toolUseId: 'u1', query: 'x', lines: ['src/a.ts', 'src/b.ts'], labels })).toBeNull()
    expect(buildSearchSurface({ toolUseId: 'u1', query: 'x', lines: [], labels })).toBeNull()
  })

  it('carries the truncation note as a callout', () => {
    const r = buildSearchSurface({
      toolUseId: 'u1', query: 'x',
      lines: ['src/a.ts:1:x'],
      note: '结果已截断，卡片仅显示前 1 行。',
      labels,
    })
    expect(r?.descriptor.blocks.some((b) => b.type === 'callout')).toBe(true)
  })

  it('shrinks rows under the byte cap and reports the drop via callout', () => {
    const long = 'x'.repeat(400)
    const lines = Array.from({ length: 200 }, (_, i) => `src/f${i}.ts:${i + 1}:${long} hit`)
    const r = buildSearchSurface({ toolUseId: 'u1', query: 'hit', lines, labels })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBeLessThan(200)
    expect(r.droppedRows).toBeGreaterThan(0)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
    const texts = r.descriptor.blocks.map((b) => (b.type === 'callout' ? b.text : '')).join('\n')
    expect(texts).toMatch(/\+\d+/)
  })
})

describe('buildGraphGroupsSurface', () => {
  const labels = { group: '分组', count: '数量', files: '文件数', unresolved: '未解析', sample: '示例' }

  it('builds a valid grouped table with numeric columns, note callout and highlight', () => {
    const r = buildGraphGroupsSurface({
      toolUseId: 'gg1',
      symbol: 'run',
      rows: [
        { key: 'src/core', count: 5, files: 2, unresolved: 1, sample: 'src/core/run.ts:12' },
        { key: 'lib', count: 2, files: 2, unresolved: 0, sample: 'lib/x.ts:3' },
      ],
      note: 'grouped by dir',
      labels,
    })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBe(2)
    const table = r.descriptor.blocks[0]
    expect(table.type).toBe('table')
    if (table.type !== 'table') return
    expect(table.columns.map((c) => c.kind)).toEqual(['mono', 'line', 'line', 'line', 'mono'])
    expect(table.columns.map((c) => c.label)).toEqual(['分组', '数量', '文件数', '未解析', '示例'])
    expect(table.rows[0]).toEqual(['src/core', 5, 2, 1, 'src/core/run.ts:12'])
    expect(table.highlight).toBe('run')
    expect(table.selectable).toBe(true)
    expect(table.filterable).toBe(true)
    expect(r.descriptor.blocks.some((b) => b.type === 'callout' && b.text === 'grouped by dir')).toBe(true)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })

  it('returns null for empty rows', () => {
    expect(buildGraphGroupsSurface({ toolUseId: 'gg1', symbol: 'x', rows: [], labels })).toBeNull()
  })

  it('caps the table at the row cap and reports dropped rows in a callout', () => {
    const rows = Array.from({ length: 250 }, (_, i) => ({
      key: `dir${i}`, count: i, files: 1, unresolved: 0, sample: `dir${i}/a.ts:1`,
    }))
    const r = buildGraphGroupsSurface({ toolUseId: 'gg1', symbol: 'x', rows, labels })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBe(SURFACE_MAX_TABLE_ROWS)
    expect(r.droppedRows).toBe(50)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
    const callout = r.descriptor.blocks.find((b) => b.type === 'callout')
    expect(callout && callout.type === 'callout' ? callout.text : '').toContain('+50')
  })

  it('shrinks rows under the byte cap and stays valid', () => {
    const long = 's'.repeat(400)
    const rows = Array.from({ length: 160 }, (_, i) => ({
      key: `dir${i}`, count: 1, files: 1, unresolved: 0, sample: `${long}${i}`,
    }))
    const r = buildGraphGroupsSurface({ toolUseId: 'gg1', symbol: 'x', rows, labels })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBeLessThan(160)
    expect(r.droppedRows).toBeGreaterThan(0)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })
})

describe('buildExploreSummarySurface', () => {
  const labels = {
    query: '查询', symbol: '符号', kind: '种类', file: '文件', line: '行',
    signature: '签名', noMatch: '无匹配',
  }
  const sym = {
    name: 'run', kind: 'method', containerName: 'Runner', path: '/p/src/run.ts', line: 12,
    signature: 'run(): void',
  }

  it('builds a single-summary table with path/line columns', () => {
    const r = buildExploreSummarySurface({ toolUseId: 'ee1', symbol: 'run', symbols: [sym], labels })
    expect(r).not.toBeNull()
    if (!r) return
    const table = r.descriptor.blocks[0]
    expect(table.type).toBe('table')
    if (table.type !== 'table') return
    expect(table.columns.map((c) => c.kind)).toEqual(['text', 'text', 'path', 'line', 'mono'])
    expect(table.rows).toEqual([['run · Runner', 'method', '/p/src/run.ts', 12, 'run(): void']])
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })

  it('builds a multi-symbol candidate table with query column and no-match rows', () => {
    const r = buildExploreSummarySurface({
      toolUseId: 'ee1',
      symbol: 'Runner run',
      groups: [
        { query: 'Runner', total: 1, candidates: [{ ...sym, containerName: null, signature: null }] },
        { query: 'missing', total: 0, candidates: [] },
      ],
      labels,
    })
    expect(r).not.toBeNull()
    if (!r) return
    const table = r.descriptor.blocks[0]
    expect(table.type).toBe('table')
    if (table.type !== 'table') return
    expect(table.columns.map((c) => c.kind)).toEqual(['text', 'text', 'text', 'path', 'line', 'mono'])
    expect(table.rows).toEqual([
      ['Runner', 'run', 'method', '/p/src/run.ts', 12, ''],
      ['missing', '无匹配', '', '', '', ''],
    ])
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })

  it('returns null when both groups and symbols are empty', () => {
    expect(buildExploreSummarySurface({ toolUseId: 'ee1', symbol: 'x', labels })).toBeNull()
    expect(buildExploreSummarySurface({ toolUseId: 'ee1', symbol: 'x', groups: [], symbols: [], labels })).toBeNull()
  })

  it('shrinks rows under the byte cap and stays valid', () => {
    const long = 'q'.repeat(400)
    const symbols = Array.from({ length: 120 }, (_, i) => ({
      name: `sym${i}`, kind: 'function', containerName: null, path: `/p/${long}${i}.ts`, line: i + 1, signature: long,
    }))
    const r = buildExploreSummarySurface({ toolUseId: 'ee1', symbol: 'sym', symbols, labels })
    expect(r).not.toBeNull()
    if (!r) return
    expect(r.shownRows).toBeLessThan(120)
    expect(r.droppedRows).toBeGreaterThan(0)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })
})

describe('buildModulesSurface', () => {
  const labels = { module: '模块', kind: '种类', manifest: '清单', artifact: '构件 ID', dependsOn: '依赖' }

  it('builds a valid module inventory table', () => {
    const r = buildModulesSurface({
      toolUseId: 'mm1',
      modules: [
        { key: '.', kind: 'maven', manifest: 'pom.xml', artifactId: 'netty-parent', dependsOn: [] },
        { key: 'codec-http', kind: 'maven', manifest: 'codec-http/pom.xml', dependsOn: ['.', 'codec'] },
      ],
      note: 'no internal dependencies',
      labels,
    })
    expect(r).not.toBeNull()
    if (!r) return
    const table = r.descriptor.blocks[0]
    expect(table.type).toBe('table')
    if (table.type !== 'table') return
    expect(table.columns.map((c) => c.kind)).toEqual(['mono', 'text', 'mono', 'text', 'text'])
    expect(table.rows).toEqual([
      ['.', 'maven', 'pom.xml', 'netty-parent', ''],
      ['codec-http', 'maven', 'codec-http/pom.xml', '', '., codec'],
    ])
    expect(r.descriptor.blocks.some((b) => b.type === 'callout' && b.text === 'no internal dependencies')).toBe(true)
    expect(validateSurfaceDescriptor(r.descriptor).ok).toBe(true)
  })

  it('returns null for an empty module list', () => {
    expect(buildModulesSurface({ toolUseId: 'mm1', modules: [], labels })).toBeNull()
  })
})

describe('v2 composition: nested containers, depth/caps', () => {
  const gridCard = (over?: Record<string, unknown>): SurfaceDescriptor => ({
    version: SURFACE_SCHEMA_VERSION,
    surfaceId: 'grid-1',
    title: '组合卡',
    blocks: [
      { type: 'grid', columns: 2, children: [
        { type: 'stat', items: [{ label: '文件', value: '3' }] },
        { type: 'stat', items: [{ label: '命中', value: '12' }] },
      ] },
      { type: 'tabs', tabs: [
        { title: '明细', children: [{ type: 'callout', tone: 'info', text: 'tab 内容' }] },
        { title: '说明', children: [{ type: 'text', text: '第二页', variant: 'caption' }] },
      ] },
      { type: 'divider' },
    ],
    ...over,
  } as unknown as SurfaceDescriptor)

  it('accepts a nested composition (grid + tabs + divider)', () => {
    expect(validateSurfaceDescriptor(gridCard()).ok).toBe(true)
  })

  it('rejects nesting past depth 3 (container at depth 3 pushes children to 4)', () => {
    const deep = gridCard()
    const container = { type: 'stack', direction: 'vertical', children: [
      { type: 'section', title: '三层', children: [
        { type: 'stack', children: [{ type: 'text', text: '太深' }] },
      ] },
    ] }
    deep.blocks = [container as never]
    const r = validateSurfaceDescriptor(deep)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('nesting deeper than 3')
  })

  it('rejects more than 12 children in one container', () => {
    const many = gridCard()
    many.blocks = [{ type: 'stack', children: Array.from({ length: 13 }, (_, i) => ({ type: 'text', text: `x${i}` })) } as never]
    const r = validateSurfaceDescriptor(many)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('1..12')
  })

  it('rejects more than 48 total nodes', () => {
    const fat = gridCard()
    const rows12 = Array.from({ length: 12 }, (_, i) => ({ type: 'text', text: `x${i}` }))
    // 5 stacks × 12 children = 60 nodes > 48, each container within the 12 cap
    fat.blocks = [1, 2, 3, 4, 5].map((n) => ({ type: 'stack', children: rows12.map((r) => ({ ...r, text: `${r.text}-${n}` })) })) as never
    const r = validateSurfaceDescriptor(fat)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('48 total blocks')
  })

  it('rejects more than 6 tabs and a nested second table', () => {
    const manyTabs = gridCard()
    manyTabs.blocks = [{ type: 'tabs', tabs: Array.from({ length: 7 }, (_, i) => ({ title: `t${i}`, children: [{ type: 'divider' }] })) } as never]
    expect(validateSurfaceDescriptor(manyTabs).ok).toBe(false)

    const twoTables = gridCard()
    twoTables.blocks = [
      searchDescriptor().blocks[0],
      { type: 'section', title: '另一张表', children: [searchDescriptor().blocks[0]] },
    ] as never
    expect(validateSurfaceDescriptor(twoTables).ok).toBe(true)
  })

  it('validates the new leaves (text/kv/list/image/progress) and their enums', () => {
    const ok = gridCard()
    ok.blocks = [
      { type: 'text', text: '正文', variant: 'strong' },
      { type: 'kv', items: [{ label: '键', value: '值' }] },
      { type: 'list', ordered: true, items: ['a', 'b'] },
      { type: 'image', src: 'assets/shot.png', alt: '截图' },
      { type: 'progress', value: 72.4, label: '进度' },
      { type: 'divider' },
    ] as never
    expect(validateSurfaceDescriptor(ok).ok).toBe(true)

    const badList = gridCard()
    badList.blocks = [{ type: 'list', items: [42] }] as never
    expect(validateSurfaceDescriptor(badList).ok).toBe(false)

    const badProgress = gridCard()
    badProgress.blocks = [{ type: 'progress', value: 120 }] as never
    expect(validateSurfaceDescriptor(badProgress).ok).toBe(false)
    const okProgress = gridCard()
    okProgress.blocks = [{ type: 'progress', value: 30, label: 'p' }] as never
    expect(validateSurfaceDescriptor(okProgress).ok).toBe(true)

    const badVariant = gridCard()
    badVariant.blocks = [{ type: 'text', text: 'x', variant: 'huge' }] as never
    expect(validateSurfaceDescriptor(badVariant).ok).toBe(false)
  })

  it('validates table v2 variants (density/zebra) and stat size', () => {
    const ok = gridCard()
    ok.blocks = [{ type: 'table', columns: [{ key: 'a' }], rows: [['x']], density: 'compact', zebra: true }] as never
    expect(validateSurfaceDescriptor(ok).ok).toBe(true)

    const badDensity = gridCard()
    badDensity.blocks = [{ type: 'table', columns: [{ key: 'a' }], rows: [['x']], density: 'tight' }] as never
    expect(validateSurfaceDescriptor(badDensity).ok).toBe(false)

    const badSize = gridCard()
    badSize.blocks = [{ type: 'stat', items: [{ label: 'a', value: 'b' }], size: 'xxl' }] as never
    expect(validateSurfaceDescriptor(badSize).ok).toBe(false)
  })
})

describe('mirror fold: tool_status carries ui', () => {
  const toolUse = (id: string): ContentBlock => ({ type: 'tool_use', id, name: 'search', status: 'running', input: {} })
  const msg = (id: string, blocks: ContentBlock[]): AgentMessage => ({ id, role: 'assistant', contentBlocks: blocks, createdAt: NOW })

  it('applies the ui patch onto the mirrored block', () => {
    const state = freshSessionState()
    state.messages = [msg('a1', [toolUse('u1')])]
    const descriptor = searchDescriptor()
    applySessionEvent(state, {
      type: 'tool_status',
      updates: [{ messageId: 'a1', toolUseId: 'u1', status: 'completed', exitCode: 0, ui: descriptor }],
    })
    const block = state.messages[0].contentBlocks[0] as ToolUseBlock
    expect(block.status).toBe('completed')
    expect(block.ui).toEqual(descriptor)
  })

  it('REPLACES the block/message objects (identity contract)', () => {
    const state = freshSessionState()
    state.messages = [msg('a1', [toolUse('u1')])]
    const beforeMsg = state.messages[0]
    const beforeBlock = beforeMsg.contentBlocks[0]
    applySessionEvent(state, {
      type: 'tool_status',
      updates: [{ messageId: 'a1', toolUseId: 'u1', status: 'completed', ui: searchDescriptor() }],
    })
    expect(state.messages[0]).not.toBe(beforeMsg)
    expect(state.messages[0].contentBlocks[0]).not.toBe(beforeBlock)
  })
})

describe('pricing: the ui mirror is unpriced', () => {
  it('a tool_use with ui prices the same as one without', () => {
    const base: AgentMessage = {
      id: 'm1', role: 'assistant', createdAt: NOW,
      contentBlocks: [{ type: 'tool_use', id: 'u1', name: 'search', status: 'completed', input: { query: 'x' } }],
    }
    const withUi: AgentMessage = {
      ...base,
      contentBlocks: [{ ...base.contentBlocks[0], ui: searchDescriptor() } as ToolUseBlock],
    }
    expect(estimateMessagesTokens([withUi])).toBe(estimateMessagesTokens([base]))
  })
})
