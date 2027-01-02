/**
 * Runtime validation for UI surface descriptors (see ./types.ts for the
 * ownership contract). Hand-rolled narrowing in the house style of
 * `parseSnapshot` (session-file-changes-store): never throws — every failure
 * returns a structured reason so the model's ```ui fence can be honestly
 * declined with an actionable message, and the renderer can silently ignore a
 * bad descriptor and fall back to the plain output view.
 *
 * v2 composition rules (recursive walk):
 *  - layout containers (section/stack/grid/tabs) carry children; every other
 *    type is a leaf;
 *  - nesting depth ≤ SURFACE_MAX_DEPTH (depth SURFACE_MAX_DEPTH holds leaves
 *    only — a container there would push children past the cap);
 *  - children per container ≤ SURFACE_MAX_CHILDREN, tabs ≤ SURFACE_MAX_TABS;
 *  - total nodes in the tree ≤ SURFACE_MAX_NODES;
 *  - MULTIPLE tables are allowed (v2 放开，user 实收「两个页签各一张表」被拒)：
 *    each keeps its own selection under a tree-path key; ask_about_selection
 *    merges selected rows across all tables;
 *  - global byte cap.
 */
import {
  SURFACE_AGENT_ACTION_IDS,
  SURFACE_BLOCK_TYPES,
  SURFACE_CALLOUT_TONES,
  SURFACE_COLUMN_KINDS,
  SURFACE_MAX_BYTES,
  SURFACE_MAX_CELL_CHARS,
  SURFACE_MAX_CHILDREN,
  SURFACE_MAX_DEPTH,
  SURFACE_MAX_NODES,
  SURFACE_MAX_TABLE_COLUMNS,
  SURFACE_MAX_TABLE_ROWS,
  SURFACE_MAX_TABS,
  SURFACE_MAX_TEXT_CHARS,
  SURFACE_SCHEMA_VERSION,
  SURFACE_STACK_DIRECTIONS,
  SURFACE_TEXT_VARIANTS,
  type SurfaceBlock,
  type SurfaceCalloutBlock,
  type SurfaceCell,
  type SurfaceDescriptor,
  type SurfaceTableBlock,
} from './types'

export type SurfaceValidation =
  | { ok: true; descriptor: SurfaceDescriptor }
  | { ok: false; reason: string }

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const cappedString = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max

const optionalString = (v: unknown, max: number): boolean =>
  v === undefined || (typeof v === 'string' && v.length <= max)

const optionalEnum = (v: unknown, values: readonly string[]): boolean =>
  v === undefined || values.includes(v as string)

const optionalBool = (v: unknown, at: string, name: string): string | null => {
  if (v !== undefined && typeof v !== 'boolean') return `${at}: ${name} must be a boolean`
  return null
}

const validCell = (v: unknown): v is SurfaceCell => {
  if (typeof v === 'number') return Number.isFinite(v)
  return typeof v === 'string' && v.length <= SURFACE_MAX_CELL_CHARS
}

interface WalkState {
  nodeCount: number
}

function validateTable(block: Record<string, unknown>, at: string): string | null {
  const columns = block.columns
  if (!Array.isArray(columns) || columns.length === 0 || columns.length > SURFACE_MAX_TABLE_COLUMNS) {
    return `${at}: columns must be an array of 1..${SURFACE_MAX_TABLE_COLUMNS}`
  }
  for (let ci = 0; ci < columns.length; ci++) {
    const col = columns[ci]
    if (!isObj(col)) return `${at}: columns[${ci}] must be an object`
    if (!cappedString(col.key, 64)) return `${at}: columns[${ci}].key must be a non-empty string (≤64 chars)`
    if (col.label !== undefined && typeof col.label !== 'string') return `${at}: columns[${ci}].label must be a string`
    if (col.label !== undefined && (col.label as string).length > 64) return `${at}: columns[${ci}].label must be ≤64 chars`
    if (col.kind !== undefined && !SURFACE_COLUMN_KINDS.includes(col.kind as never)) {
      return `${at}: columns[${ci}].kind must be one of ${SURFACE_COLUMN_KINDS.join('|')}`
    }
  }
  const rows = block.rows
  if (!Array.isArray(rows) || rows.length > SURFACE_MAX_TABLE_ROWS) {
    return `${at}: rows must be an array of ≤${SURFACE_MAX_TABLE_ROWS}`
  }
  for (let ri = 0; ri < rows.length; ri++) {
    const row = rows[ri]
    if (!Array.isArray(row) || row.length !== columns.length) {
      return `${at}: rows[${ri}] must have exactly ${columns.length} cells (one per column)`
    }
    for (let ci = 0; ci < row.length; ci++) {
      if (!validCell(row[ci])) return `${at}: rows[${ri}][${ci}] must be a finite number or string (≤${SURFACE_MAX_CELL_CHARS} chars)`
    }
  }
  if (!optionalString(block.highlight, 200)) return `${at}: highlight must be a string (≤200 chars)`
  const sel = optionalBool(block.selectable, at, 'selectable')
  if (sel) return sel
  const filt = optionalBool(block.filterable, at, 'filterable')
  if (filt) return filt
  const zebra = optionalBool(block.zebra, at, 'zebra')
  if (zebra) return zebra
  if (block.density !== undefined && block.density !== 'compact' && block.density !== 'normal') {
    return `${at}: density must be 'compact' | 'normal'`
  }
  return null
}

/** Validate one node (non-recursive part); children walking is the caller's
 *  job so depth/count accounting stays in one place. */
function validateNodeShallow(block: Record<string, unknown>, at: string): string | null {
  const type = block.type
  if (typeof type !== 'string' || !SURFACE_BLOCK_TYPES.includes(type as never)) {
    return `${at}: unknown component type ${JSON.stringify(type)} (allowed: ${SURFACE_BLOCK_TYPES.join(', ')})`
  }
  if (type === 'table') return validateTable(block, at)
  if (type === 'stat') {
    const items = block.items
    if (!Array.isArray(items) || items.length === 0 || items.length > 12) return `${at}: items must be an array of 1..12`
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!isObj(item)) return `${at}: items[${i}] must be an object`
      if (!cappedString(item.label, 100)) return `${at}: items[${i}].label must be a non-empty string (≤100 chars)`
      if (!cappedString(item.value, 100)) return `${at}: items[${i}].value must be a non-empty string (≤100 chars)`
    }
    if (block.size !== undefined && block.size !== 'sm' && block.size !== 'md' && block.size !== 'lg') {
      return `${at}: size must be 'sm' | 'md' | 'lg'`
    }
    return null
  }
  if (type === 'callout') {
    const callout = block as Partial<SurfaceCalloutBlock>
    if (!cappedString(callout.text, SURFACE_MAX_TEXT_CHARS)) {
      return `${at}: text must be a non-empty string (≤${SURFACE_MAX_TEXT_CHARS} chars)`
    }
    if (callout.tone !== undefined && !SURFACE_CALLOUT_TONES.includes(callout.tone as never)) {
      return `${at}: tone must be one of ${SURFACE_CALLOUT_TONES.join('|')}`
    }
    return null
  }
  if (type === 'actions') {
    const actions = block.actions
    if (!Array.isArray(actions) || actions.length === 0 || actions.length > 4) {
      return `${at}: actions must be an array of 1..4`
    }
    for (let i = 0; i < actions.length; i++) {
      const action = actions[i]
      if (!isObj(action)) return `${at}: actions[${i}] must be an object`
      if (!SURFACE_AGENT_ACTION_IDS.includes(action.id as never)) {
        return `${at}: actions[${i}].id must be one of ${SURFACE_AGENT_ACTION_IDS.join('|')}`
      }
      if (action.label !== undefined && typeof action.label !== 'string') return `${at}: actions[${i}].label must be a string`
      if (action.label !== undefined && (action.label as string).length > 40) return `${at}: actions[${i}].label must be ≤40 chars`
    }
    return null
  }
  if (type === 'text') {
    if (!cappedString(block.text, SURFACE_MAX_TEXT_CHARS)) return `${at}: text must be a non-empty string (≤${SURFACE_MAX_TEXT_CHARS} chars)`
    if (!optionalEnum(block.variant, SURFACE_TEXT_VARIANTS)) return `${at}: variant must be one of ${SURFACE_TEXT_VARIANTS.join('|')}`
    return null
  }
  if (type === 'kv') {
    const items = block.items
    if (!Array.isArray(items) || items.length === 0 || items.length > 16) return `${at}: items must be an array of 1..16`
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!isObj(item)) return `${at}: items[${i}] must be an object`
      if (!cappedString(item.label, 100)) return `${at}: items[${i}].label must be a non-empty string (≤100 chars)`
      if (!cappedString(item.value, 100)) return `${at}: items[${i}].value must be a non-empty string (≤100 chars)`
    }
    return null
  }
  if (type === 'list') {
    const items = block.items
    if (!Array.isArray(items) || items.length === 0 || items.length > 24) return `${at}: items must be an array of 1..24`
    for (let i = 0; i < items.length; i++) {
      if (!cappedString(items[i], SURFACE_MAX_CELL_CHARS)) return `${at}: items[${i}] must be a non-empty string (≤${SURFACE_MAX_CELL_CHARS} chars)`
    }
    const ordered = optionalBool(block.ordered, at, 'ordered')
    if (ordered) return ordered
    return null
  }
  if (type === 'image') {
    if (!cappedString(block.src, 500)) return `${at}: src must be a non-empty string (≤500 chars)`
    if (block.alt !== undefined && (typeof block.alt !== 'string' || (block.alt as string).length > 200)) {
      return `${at}: alt must be a string (≤200 chars)`
    }
    return null
  }
  if (type === 'progress') {
    if (typeof block.value !== 'number' || !Number.isFinite(block.value) || block.value < 0 || block.value > 100) {
      return `${at}: value must be a number in 0..100`
    }
    if (block.label !== undefined && (typeof block.label !== 'string' || (block.label as string).length > 100)) {
      return `${at}: label must be a string (≤100 chars)`
    }
    return null
  }
  // divider — no payload
  return null
}

/** Recursively walk the block tree, enforcing depth/children/node caps. */
function walkBlocks(blocks: unknown, depth: number, at: string, state: WalkState): string | null {
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > SURFACE_MAX_CHILDREN) {
    return `${at}: must be an array of 1..${SURFACE_MAX_CHILDREN}`
  }
  if (depth > SURFACE_MAX_DEPTH) {
    return `${at}: nesting deeper than ${SURFACE_MAX_DEPTH} is not allowed`
  }
  for (let i = 0; i < blocks.length; i++) {
    const ati = `${at}[${i}]`
    const block = blocks[i]
    if (!isObj(block)) return `${ati}: must be an object`
    state.nodeCount++
    if (state.nodeCount > SURFACE_MAX_NODES) {
      return `${ati}: card exceeds ${SURFACE_MAX_NODES} total blocks — split the card or drop detail`
    }
    const reason = validateNodeShallow(block, ati)
    if (reason) return reason
    // Containers recurse; anything at the depth ceiling may not.
    const type = block.type as string
    if (type === 'tabs') {
      const tabs = block.tabs
      if (!Array.isArray(tabs) || tabs.length === 0 || tabs.length > SURFACE_MAX_TABS) {
        return `${ati}: tabs must be an array of 1..${SURFACE_MAX_TABS}`
      }
      for (let ti = 0; ti < tabs.length; ti++) {
        const tab = tabs[ti]
        if (!isObj(tab)) return `${ati}: tabs[${ti}] must be an object`
        if (!cappedString(tab.title, 100)) return `${ati}: tabs[${ti}].title must be a non-empty string (≤100 chars)`
        if (depth + 1 > SURFACE_MAX_DEPTH) {
          return `${ati}: nesting deeper than ${SURFACE_MAX_DEPTH} is not allowed`
        }
        const childReason = walkBlocks(tab.children, depth + 1, `${ati}.tabs[${ti}].children`, state)
        if (childReason) return childReason
      }
      continue
    }
    if (type === 'section' || type === 'stack' || type === 'grid') {
      if (depth + 1 > SURFACE_MAX_DEPTH) {
        return `${ati}: nesting deeper than ${SURFACE_MAX_DEPTH} is not allowed`
      }
      if (type === 'section' && !cappedString(block.title, 100)) {
        return `${ati}: title must be a non-empty string (≤100 chars)`
      }
      if (type === 'stack' && !optionalEnum(block.direction, SURFACE_STACK_DIRECTIONS)) {
        return `${ati}: direction must be one of ${SURFACE_STACK_DIRECTIONS.join('|')}`
      }
      if (type === 'grid' && block.columns !== undefined && block.columns !== 2 && block.columns !== 3) {
        return `${ati}: columns must be 2 or 3`
      }
      const childReason = walkBlocks(block.children, depth + 1, `${ati}.children`, state)
      if (childReason) return childReason
    }
  }
  return null
}

/** Validate an untrusted value into a `SurfaceDescriptor`. Never throws. */
export function validateSurfaceDescriptor(value: unknown): SurfaceValidation {
  if (!isObj(value)) return { ok: false, reason: 'surface must be an object' }
  if (value.version !== SURFACE_SCHEMA_VERSION) {
    return { ok: false, reason: `version must be ${SURFACE_SCHEMA_VERSION}` }
  }
  if (!cappedString(value.surfaceId, 128)) {
    return { ok: false, reason: 'surfaceId must be a non-empty string (≤128 chars)' }
  }
  if (value.title !== undefined && (typeof value.title !== 'string' || (value.title as string).length > 200)) {
    return { ok: false, reason: 'title must be a string (≤200 chars)' }
  }
  const blocks = value.blocks
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { ok: false, reason: `blocks must be a non-empty array (≤${SURFACE_MAX_CHILDREN} at top level)` }
  }
  const state: WalkState = { nodeCount: 0 }
  const reason = walkBlocks(blocks, 1, 'blocks', state)
  if (reason) return { ok: false, reason }
  let bytes = -1
  try {
    bytes = JSON.stringify(value).length
  } catch {
    return { ok: false, reason: 'surface is not JSON-serializable' }
  }
  if (bytes > SURFACE_MAX_BYTES) {
    return { ok: false, reason: `surface exceeds the ${SURFACE_MAX_BYTES}-byte cap (got ${bytes}) — put large data in the tool result, not the card` }
  }
  return { ok: true, descriptor: value as unknown as SurfaceDescriptor }
}

/** Boolean convenience for render gates (`block.ui && isSurfaceDescriptor(block.ui)`). */
export function isSurfaceDescriptor(value: unknown): value is SurfaceDescriptor {
  return validateSurfaceDescriptor(value).ok
}

/** Narrow a validated table block (the renderer and the action composer both
 *  need the columns/rows pair). Returns null when the block is not a table. */
export function surfaceTableOf(block: SurfaceBlock): SurfaceTableBlock | null {
  return block.type === 'table' ? (block as SurfaceTableBlock) : null
}
