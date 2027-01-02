/**
 * UI surface catalog (PLAN-ui-surfaces；v2 = 嵌套组合，2026-12-29 user「感觉
 * 输出的样式很固定」裁定开组合层): the declarative descriptor a host tool
 * (search results) or the model (```ui fence in the answer body) attaches so
 * the transcript renders a native card instead of raw text.
 *
 * Division of labor — the A2UI-inspired split this module exists for:
 *  - The descriptor is DATA ONLY. No HTML/CSS/JS, no colors, no fonts. Visual
 *    identity (theme tokens, spacing, i18n, a11y, selection policy) lives in
 *    the host renderer (`components/chat/surfaces/`); the descriptor picks
 *    catalog components, fills semantic fields, and COMPOSES them through
 *    layout containers — flexibility comes from structure, never from style.
 *  - The descriptor NEVER reaches the LLM wire. `ToolUseBlock.ui` is a display
 *    mirror exactly like `output`: both LLM adapters map tool_use blocks
 *    field-explicitly, so the field is dropped in transit; `priceBlock` does
 *    not price it (runtime-only mutations are unpriced by contract). (The
 *    ```ui fence in model prose is the model's own text and rides the context
 *    by design — that channel opted in.)
 *  - The descriptor RIDES content_blocks JSON through persistence (the
 *    message sanitizer strips only tool_use.status), so a surface replays
 *    after restart and reaches the extension snapshot untouched (the panel
 *    simply ignores it for now).
 *
 * Composition model (v2): blocks form a nested tree. Layout containers
 * (section / stack / grid / tabs) hold children; every other type is a leaf.
 * Nesting depth is capped (≤3) and children per container are capped (≤12) —
 * composition freedom stays inside guardrails, and each card still carries at
 * most ONE table (the ActionBar's agent action binds to it).
 *
 * Caps exist because the descriptor travels the session-event stream and the
 * persisted message row: keep a card small — large data belongs in tool
 * results (the model reads them), not in UI descriptions.
 */

export const SURFACE_SCHEMA_VERSION = 1

/** Structural caps — the validator rejects the whole descriptor past these. */
export const SURFACE_MAX_NODES = 48
/** Block depth: top-level blocks are depth 1; a container's children are one
 *  level deeper. Containers may sit at depth 1..SURFACE_MAX_DEPTH-1; depth
 *  SURFACE_MAX_DEPTH holds leaves only. */
export const SURFACE_MAX_DEPTH = 3
export const SURFACE_MAX_CHILDREN = 12
export const SURFACE_MAX_TABS = 6
export const SURFACE_MAX_TABLE_ROWS = 200
export const SURFACE_MAX_TABLE_COLUMNS = 12
export const SURFACE_MAX_BYTES = 32_000
/** Per-string cap for cells / labels / callout text (chars). */
export const SURFACE_MAX_CELL_CHARS = 500
export const SURFACE_MAX_TEXT_CHARS = 2_000

/** Column kinds drive renderer behavior. `path` + `line` on the same row make
 *  the row clickable → `openInPreviewPane(path, { mode: 'line', line })`;
 *  `mono` renders in the code font with query-highlight support. */
export type SurfaceColumnKind = 'text' | 'mono' | 'path' | 'line'
export const SURFACE_COLUMN_KINDS: readonly SurfaceColumnKind[] = ['text', 'mono', 'path', 'line']

export interface SurfaceColumn {
  key: string
  label?: string
  kind?: SurfaceColumnKind
}

export type SurfaceCell = string | number

export interface SurfaceTableBlock {
  type: 'table'
  columns: SurfaceColumn[]
  /** Rows are arrays aligned to `columns` (not objects) — compact on the wire
   *  and unambiguous to validate. */
  rows: SurfaceCell[][]
  /** Substring highlighted in `mono` cells (the search query, typically). */
  highlight?: string
  /** Rows get checkboxes; the selection feeds ActionBar agent actions. */
  selectable?: boolean
  /** Local filter input above the rows (renderer defaults it on for >8 rows). */
  filterable?: boolean
  /** v2: `compact` tightens row padding for wide tables; `zebra` stripes rows. */
  density?: 'compact' | 'normal'
  zebra?: boolean
}

export interface SurfaceStatItem {
  label: string
  value: string
}
export interface SurfaceStatBlock {
  type: 'stat'
  items: SurfaceStatItem[]
  /** v2: tile text scale (sm: caption/12, md: default 13, lg: 15 headline). */
  size?: 'sm' | 'md' | 'lg'
}

export type SurfaceCalloutTone = 'info' | 'success' | 'warn' | 'error'
export const SURFACE_CALLOUT_TONES: readonly SurfaceCalloutTone[] = ['info', 'success', 'warn', 'error']
export interface SurfaceCalloutBlock {
  type: 'callout'
  tone?: SurfaceCalloutTone
  text: string
}

/** Agent actions enter the conversation as a user turn (the ONE send contract,
 *  `useChatController.handleRequest`); local actions stay host-side functions
 *  and are behavior-driven (row click → preview), not descriptor-declared, in
 *  v1. The whitelist is closed — the model cannot invent action ids. Prose
 *  (```ui fence) cards carry no send channel, so their actions block hides. */
export type SurfaceAgentActionId = 'ask_about_selection'
export const SURFACE_AGENT_ACTION_IDS: readonly SurfaceAgentActionId[] = ['ask_about_selection']

export interface SurfaceActionSpec {
  id: SurfaceAgentActionId
  /** Optional label override; the renderer falls back to the i18n default. */
  label?: string
}
export interface SurfaceActionsBlock {
  type: 'actions'
  actions: SurfaceActionSpec[]
}

// ── v2 leaves ──────────────────────────────────────────────────────────

export type SurfaceTextVariant = 'body' | 'caption' | 'strong'
export const SURFACE_TEXT_VARIANTS: readonly SurfaceTextVariant[] = ['body', 'caption', 'strong']
export interface SurfaceTextBlock {
  type: 'text'
  text: string
  variant?: SurfaceTextVariant
}

export interface SurfaceKvItem {
  label: string
  value: string
}
export interface SurfaceKvBlock {
  type: 'kv'
  items: SurfaceKvItem[]
}

export interface SurfaceListBlock {
  type: 'list'
  ordered?: boolean
  items: string[]
}

/** Local workspace path (or file://) — rendered through the app's sanctioned
 *  local-file URL builder; the sandbox and the serve-side traversal gate stay
 *  in charge. */
export interface SurfaceImageBlock {
  type: 'image'
  src: string
  alt?: string
}

export interface SurfaceProgressBlock {
  type: 'progress'
  /** 0..100 (clamped, non-finite rejected). */
  value: number
  label?: string
}

export interface SurfaceDividerBlock {
  type: 'divider'
}

// ── v2 layout containers ───────────────────────────────────────────────

export interface SurfaceSectionBlock {
  type: 'section'
  title: string
  children: SurfaceBlock[]
}

export interface SurfaceStackBlock {
  type: 'stack'
  direction?: 'vertical' | 'horizontal'
  children: SurfaceBlock[]
}
export const SURFACE_STACK_DIRECTIONS: readonly NonNullable<SurfaceStackBlock['direction']>[] = ['vertical', 'horizontal']

export interface SurfaceGridBlock {
  type: 'grid'
  columns?: 2 | 3
  children: SurfaceBlock[]
}

export interface SurfaceTabItem {
  title: string
  children: SurfaceBlock[]
}
export interface SurfaceTabsBlock {
  type: 'tabs'
  tabs: SurfaceTabItem[]
}

export type SurfaceBlock =
  | SurfaceTableBlock
  | SurfaceStatBlock
  | SurfaceCalloutBlock
  | SurfaceActionsBlock
  | SurfaceTextBlock
  | SurfaceKvBlock
  | SurfaceListBlock
  | SurfaceImageBlock
  | SurfaceProgressBlock
  | SurfaceDividerBlock
  | SurfaceSectionBlock
  | SurfaceStackBlock
  | SurfaceGridBlock
  | SurfaceTabsBlock

export const SURFACE_BLOCK_TYPES: readonly SurfaceBlock['type'][] = [
  'table', 'stat', 'callout', 'actions',
  'text', 'kv', 'list', 'image', 'progress', 'divider',
  'section', 'stack', 'grid', 'tabs',
]

/** Container types: the only blocks that may carry `children` (tabs carries
 *  `tabs[].children` instead). Enforced by the validator, honored by the
 *  renderer's recursion. */
export const SURFACE_CONTAINER_TYPES: readonly SurfaceBlock['type'][] = ['section', 'stack', 'grid', 'tabs']

export interface SurfaceDescriptor {
  version: typeof SURFACE_SCHEMA_VERSION
  /** Stable per-card identity (source component id in action payloads). */
  surfaceId: string
  title?: string
  blocks: SurfaceBlock[]
}
